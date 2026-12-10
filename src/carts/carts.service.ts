import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { AddCartItemDto, UpdateCartItemDto } from './dto';
import { effectivePrice } from '../common/pricing/effective-price';

const CART_INCLUDE = {
  cart_items: {
    orderBy: { created_at: 'asc' as const },
    include: {
      catalog_items: {
        select: {
          id: true,
          name: true,
          image_url: true,
          is_on_offer: true,
          offer_price_amount: true,
        },
      },
      catalog_item_variants: { select: { id: true, name: true } },
      branch_catalog_items: {
        select: {
          id: true,
          price_amount: true,
          stock_qty: true,
          availability_mode: true,
        },
      },
    },
  },
  stores: { select: { name: true } },
} satisfies Prisma.cartsInclude;

type LoadedCart = Prisma.cartsGetPayload<{ include: typeof CART_INCLUDE }>;

const EMPTY_CART_FALLBACK = {
  items: [],
  subtotal: 0,
  total: 0,
  store_name: null,
  store_id: null,
  branch_id: null,
  item_count: 0,
};

@Injectable()
export class CartsService {
  constructor(private prisma: PrismaService) {}

  async getOrCreateCart(userId: string, storeId: string, branchId: string) {
    const branch = await this.prisma.store_branches.findFirst({
      where: { id: branchId, store_id: storeId, status: 'active' },
      select: { id: true },
    });
    if (!branch) throw new BadRequestException('Sucursal no válida');

    let cart = await this.prisma.carts.findFirst({
      where: {
        customer_user_id: userId,
        store_id: storeId,
        branch_id: branchId,
        status: 'active',
      },
      include: CART_INCLUDE,
    });

    if (!cart) {
      try {
        cart = await this.prisma.carts.create({
          data: {
            customer_user_id: userId,
            store_id: storeId,
            branch_id: branchId,
          },
          include: CART_INCLUDE,
        });
      } catch (err) {
        // Handle race with uq_active_cart_per_branch by re-fetching the winner.
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          cart = await this.prisma.carts.findFirst({
            where: {
              customer_user_id: userId,
              store_id: storeId,
              branch_id: branchId,
              status: 'active',
            },
            include: CART_INCLUDE,
          });
        } else {
          throw err;
        }
      }
    }

    if (!cart) throw new NotFoundException('Carrito no encontrado');

    await this._syncLoadedCartsPrices([cart]);
    return this._formatCart(cart);
  }

  async addItem(userId: string, dto: AddCartItemDto) {
    const cartId = await this.prisma.$transaction(
      async (tx) => {
        const branchCatalog = await tx.branch_catalog_items.findFirst({
          where: {
            id: dto.branch_catalog_item_id,
            branch_id: dto.branch_id,
            catalog_item_id: dto.catalog_item_id,
            is_available: true,
            catalog_items: { is_active: true },
            store_branches: {
              store_id: dto.store_id,
              status: 'active',
              accepts_orders: true,
              stores: { status: 'active' },
            },
          },
          include: {
            catalog_items: {
              select: { is_on_offer: true, offer_price_amount: true },
            },
          },
        });
        if (!branchCatalog)
          throw new BadRequestException('Producto no disponible');

        const variantId = dto.variant_id ?? branchCatalog.variant_id;
        if (variantId !== branchCatalog.variant_id) {
          throw new BadRequestException(
            'La variante no corresponde al producto de la sucursal',
          );
        }
        if (variantId) {
          const variant = await tx.catalog_item_variants.findFirst({
            where: {
              id: variantId,
              catalog_item_id: dto.catalog_item_id,
              is_active: true,
            },
            select: { id: true },
          });
          if (!variant) throw new BadRequestException('Variante no disponible');
        }

        if (
          branchCatalog.availability_mode === 'stock' &&
          branchCatalog.stock_qty !== null
        ) {
          if (branchCatalog.stock_qty < dto.qty) {
            throw new BadRequestException(
              `Stock insuficiente. Disponible: ${branchCatalog.stock_qty}`,
            );
          }
        }

        let cart = await tx.carts.findFirst({
          where: {
            customer_user_id: userId,
            store_id: dto.store_id,
            branch_id: dto.branch_id,
            status: 'active',
          },
        });

        if (!cart) {
          cart = await tx.carts.create({
            data: {
              customer_user_id: userId,
              store_id: dto.store_id,
              branch_id: dto.branch_id,
            },
          });
        }

        const price = effectivePrice({
          basePrice: branchCatalog.price_amount,
          isOnOffer: branchCatalog.catalog_items.is_on_offer,
          offerPrice: branchCatalog.catalog_items.offer_price_amount,
        });
        const existing = await tx.cart_items.findFirst({
          where: {
            cart_id: cart.id,
            catalog_item_id: dto.catalog_item_id,
            variant_id: variantId,
            branch_catalog_item_id: dto.branch_catalog_item_id,
          },
        });

        if (existing) {
          const newQty = existing.qty + dto.qty;
          if (
            branchCatalog.availability_mode === 'stock' &&
            branchCatalog.stock_qty !== null
          ) {
            if (branchCatalog.stock_qty < newQty) {
              throw new BadRequestException(
                `Stock insuficiente para agregar más. Tienes ${existing.qty} en carrito, disponible: ${branchCatalog.stock_qty}`,
              );
            }
          }

          await tx.cart_items.update({
            where: { id: existing.id },
            data: {
              qty: newQty,
              unit_price_amount: price,
              notes: dto.notes ?? existing.notes,
            },
          });
        } else {
          await tx.cart_items.create({
            data: {
              cart_id: cart.id,
              catalog_item_id: dto.catalog_item_id,
              variant_id: variantId,
              branch_catalog_item_id: dto.branch_catalog_item_id,
              qty: dto.qty,
              unit_price_amount: price,
              notes: dto.notes,
            },
          });
        }

        // Touch the cart row so checkout and item modifications conflict rather than lose updates.
        await tx.carts.update({
          where: { id: cart.id, status: 'active' },
          data: { updated_at: new Date() },
        });
        return cart.id;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    const formatted = await this._loadFormattedCartById(cartId);
    if (!formatted) throw new NotFoundException('Carrito no encontrado');
    return formatted;
  }

  async updateItem(userId: string, itemId: string, dto: UpdateCartItemDto) {
    const cartId = await this.prisma.$transaction(
      async (tx) => {
        const item = await tx.cart_items.findFirst({
          where: {
            id: itemId,
            carts: {
              customer_user_id: userId,
              status: 'active',
            },
          },
          include: {
            branch_catalog_items: true,
          },
        });

        if (!item) throw new NotFoundException('Item no encontrado');

        const id = item.cart_id;
        await tx.carts.update({
          where: { id, status: 'active' },
          data: { updated_at: new Date() },
        });

        if (dto.qty !== undefined) {
          if (dto.qty < 1) {
            await tx.cart_items.delete({ where: { id: itemId } });
          } else {
            const bci = item.branch_catalog_items;
            if (
              bci &&
              bci.availability_mode === 'stock' &&
              bci.stock_qty !== null
            ) {
              if (bci.stock_qty < dto.qty) {
                throw new BadRequestException(
                  `Stock insuficiente. Máximo disponible: ${bci.stock_qty}`,
                );
              }
            }

            await tx.cart_items.update({
              where: { id: itemId },
              data: {
                qty: dto.qty,
                ...(dto.notes !== undefined && { notes: dto.notes }),
              },
            });
          }
        } else if (dto.notes !== undefined) {
          await tx.cart_items.update({
            where: { id: itemId },
            data: { notes: dto.notes },
          });
        }

        return id;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    return (
      (await this._loadFormattedCartById(cartId)) ?? { ...EMPTY_CART_FALLBACK }
    );
  }

  async removeItem(userId: string, itemId: string) {
    const cartId = await this.prisma.$transaction(
      async (tx) => {
        const item = await tx.cart_items.findFirst({
          where: {
            id: itemId,
            carts: { customer_user_id: userId, status: 'active' },
          },
        });

        if (!item) throw new NotFoundException('Item no encontrado');

        const id = item.cart_id;
        await tx.carts.update({
          where: { id, status: 'active' },
          data: { updated_at: new Date() },
        });
        await tx.cart_items.delete({ where: { id: itemId } });

        return id;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    return (
      (await this._loadFormattedCartById(cartId)) ?? { ...EMPTY_CART_FALLBACK }
    );
  }

  async getMyCarts(userId: string) {
    const carts = await this.prisma.carts.findMany({
      where: { customer_user_id: userId, status: 'active' },
      include: CART_INCLUDE,
    });

    await this._syncLoadedCartsPrices(carts);
    return carts.map((c) => this._formatCart(c));
  }

  private async _loadFormattedCartById(cartId: string) {
    const cart = await this.prisma.carts.findFirst({
      where: { id: cartId, status: 'active' },
      include: CART_INCLUDE,
    });
    if (!cart) return null;
    await this._syncLoadedCartsPrices([cart]);
    return this._formatCart(cart);
  }

  private async _syncLoadedCartsPrices(carts: LoadedCart[]) {
    const updates: Array<ReturnType<typeof this.prisma.cart_items.update>> = [];
    for (const cart of carts) {
      for (const ci of cart.cart_items) {
        const effective = effectivePrice({
          basePrice: ci.branch_catalog_items.price_amount,
          isOnOffer: ci.catalog_items.is_on_offer,
          offerPrice: ci.catalog_items.offer_price_amount,
        });
        const current = Number(ci.unit_price_amount);
        if (current === effective) continue;
        // Reflect updated price in-memory so callers do not need to re-fetch the cart.
        (ci as { unit_price_amount: unknown }).unit_price_amount = effective;
        updates.push(
          this.prisma.cart_items.update({
            where: { id: ci.id },
            data: { unit_price_amount: effective },
          }),
        );
      }
    }

    if (updates.length > 0) {
      await this.prisma.$transaction(updates);
    }
  }

  private _formatCart(cart: {
    id: string;
    store_id: string;
    branch_id: string;
    cart_items: Array<{
      id: string;
      catalog_item_id: string;
      variant_id: string | null;
      branch_catalog_item_id: string;
      qty: number;
      unit_price_amount: { toNumber: () => number } | number;
      notes: string | null;
      catalog_items: { name: string; image_url: string | null };
      catalog_item_variants: { name: string } | null;
      branch_catalog_items: {
        price_amount: { toNumber: () => number } | number;
      };
    }>;
    stores: { name: string };
  }) {
    const items = cart.cart_items.map((ci) => {
      const price =
        typeof ci.unit_price_amount === 'object'
          ? (ci.unit_price_amount.toNumber?.() ?? Number(ci.unit_price_amount))
          : Number(ci.unit_price_amount);
      return {
        id: ci.id,
        catalog_item_id: ci.catalog_item_id,
        variant_id: ci.variant_id,
        branch_catalog_item_id: ci.branch_catalog_item_id,
        name: ci.catalog_items.name,
        image_url: ci.catalog_items.image_url,
        variant_name: ci.catalog_item_variants?.name,
        qty: ci.qty,
        unit_price: Number(price.toFixed(2)),
        line_total: Number((price * ci.qty).toFixed(2)),
        notes: ci.notes,
      };
    });

    const subtotal = Number(
      items.reduce((s, i) => s + i.line_total, 0).toFixed(2),
    );

    return {
      id: cart.id,
      store_id: cart.store_id,
      branch_id: cart.branch_id,
      store_name: cart.stores.name,
      items,
      subtotal,
      total: subtotal,
      item_count: items.reduce((s, i) => s + i.qty, 0),
    };
  }
}
