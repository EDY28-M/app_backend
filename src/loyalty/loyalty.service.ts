import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { effectivePrice } from '../common/pricing/effective-price';

type LoyaltyLevel = 'bronce' | 'oro' | 'platino';
type DbClient = Prisma.TransactionClient | PrismaService;

interface LoyaltyAccountRow {
  id: string;
  user_id: string;
  points_balance: number;
  lifetime_points: number;
  level: LoyaltyLevel;
  new_user_shipping_free_until: Date | null;
  welcome_popup_last_shown_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class LoyaltyService {
  readonly signupBonusPoints = 200;
  readonly pointsPerSolRedeem = 100;
  readonly pointsPerSolEarn = 5;
  readonly newUserFreeShippingDays = 15;
  readonly welcomePopupDays = 5;
  readonly goldMinLifetimePoints = 1000;
  readonly platinumMinLifetimePoints = 3000;
  readonly standardDeliveryFee = 5;
  readonly goldFreeShippingMinSubtotal = 35;

  constructor(private prisma: PrismaService) {}

  private _levelFromLifetime(lifetimePoints: number): LoyaltyLevel {
    if (lifetimePoints >= this.platinumMinLifetimePoints) return 'platino';
    if (lifetimePoints >= this.goldMinLifetimePoints) return 'oro';
    return 'bronce';
  }

  private _nextLevelInfo(lifetimePoints: number) {
    if (lifetimePoints < this.goldMinLifetimePoints) {
      return {
        next_level: 'oro' as LoyaltyLevel,
        points_to_next_level: this.goldMinLifetimePoints - lifetimePoints,
      };
    }
    if (lifetimePoints < this.platinumMinLifetimePoints) {
      return {
        next_level: 'platino' as LoyaltyLevel,
        points_to_next_level: this.platinumMinLifetimePoints - lifetimePoints,
      };
    }
    return {
      next_level: null,
      points_to_next_level: 0,
    };
  }

  private _levelBenefits(level: LoyaltyLevel) {
    if (level === 'platino') {
      return {
        title: 'Platino',
        description: 'Todos los envios son gratis.',
      };
    }
    if (level === 'oro') {
      return {
        title: 'Oro',
        description: 'Algunos pedidos tienen envio gratis (desde S/ 35).',
      };
    }
    return {
      title: 'Bronce',
      description: 'Nivel basico.',
    };
  }

  private _daysRemaining(until: Date | null): number {
    if (!until) return 0;
    const ms = until.getTime() - Date.now();
    if (ms <= 0) return 0;
    return Math.ceil(ms / (1000 * 60 * 60 * 24));
  }

  private async _findAccount(
    userId: string,
    client: DbClient = this.prisma,
  ): Promise<LoyaltyAccountRow | null> {
    const account = await client.customer_loyalty_accounts.findUnique({
      where: { user_id: userId },
    });
    if (!account) return null;
    return {
      ...account,
      level: account.level as LoyaltyLevel,
    };
  }

  async ensureAccount(userId: string, client: DbClient = this.prisma) {
    const existing = await this._findAccount(userId, client);
    if (existing) return existing;

    await client.customer_loyalty_accounts.createMany({
      data: [
        {
          user_id: userId,
          points_balance: 0,
          lifetime_points: 0,
          level: 'bronce',
        },
      ],
      skipDuplicates: true,
    });

    const created = await this._findAccount(userId, client);
    if (!created) {
      throw new Error('No se pudo crear cuenta de lealtad');
    }
    return created;
  }

  async createWelcomeAccount(userId: string) {
    const existing = await this._findAccount(userId);
    if (existing) return existing;

    const freeUntil = new Date();
    freeUntil.setDate(freeUntil.getDate() + this.newUserFreeShippingDays);

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.customer_loyalty_accounts.create({
          data: {
            user_id: userId,
            points_balance: this.signupBonusPoints,
            lifetime_points: this.signupBonusPoints,
            level: 'bronce',
            new_user_shipping_free_until: freeUntil,
          },
        });
        await tx.loyalty_point_transactions.create({
          data: {
            user_id: userId,
            type: 'bonus',
            points: this.signupBonusPoints,
            amount_soles: Number(
              (this.signupBonusPoints / this.pointsPerSolRedeem).toFixed(2),
            ),
            description: 'Bono de bienvenida por registro',
          },
        });
      });
    } catch (error: unknown) {
      if (
        !(
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        )
      )
        throw error;
    }

    const created = await this._findAccount(userId);
    if (!created) {
      throw new Error('No se pudo crear cuenta de bienvenida');
    }
    return created;
  }

  async getLoyaltyOverview(
    userId: string,
    opts?: { consumeWelcomePopup?: boolean },
    client: DbClient = this.prisma,
  ) {
    const consumePopup = opts?.consumeWelcomePopup ?? false;
    let account = await this.ensureAccount(userId, client);

    const computedLevel = this._levelFromLifetime(account.lifetime_points);
    if (account.level !== computedLevel) {
      await client.customer_loyalty_accounts.update({
        where: { user_id: userId },
        data: { level: computedLevel },
      });
      account = (await this._findAccount(userId, client)) ?? account;
    }

    const shippingDaysRemaining = this._daysRemaining(
      account.new_user_shipping_free_until,
    );
    const isNewUserShippingActive = shippingDaysRemaining > 0;

    const accountAgeDays = Math.floor(
      (Date.now() - new Date(account.created_at).getTime()) /
        (1000 * 60 * 60 * 24),
    );

    let showWelcomePopup = false;
    if (
      consumePopup &&
      isNewUserShippingActive &&
      accountAgeDays <= this.welcomePopupDays &&
      !account.welcome_popup_last_shown_at
    ) {
      showWelcomePopup = true;
      await client.customer_loyalty_accounts.update({
        where: { user_id: userId },
        data: { welcome_popup_last_shown_at: new Date() },
      });
    }

    const next = this._nextLevelInfo(account.lifetime_points);

    return {
      points_balance: account.points_balance,
      lifetime_points: account.lifetime_points,
      level: account.level,
      level_label: this._levelBenefits(account.level).title,
      level_description: this._levelBenefits(account.level).description,
      points_value_soles: Number(
        (account.points_balance / this.pointsPerSolRedeem).toFixed(2),
      ),
      points_per_10_soles: 1000,
      conversion_rate: {
        points_per_1_sol: this.pointsPerSolRedeem,
        points_per_10_soles: 1000,
      },
      next_level: next.next_level,
      points_to_next_level: next.points_to_next_level,
      is_new_user_shipping_active: isNewUserShippingActive,
      new_user_shipping_days_remaining: shippingDaysRemaining,
      new_user_shipping_free_until: account.new_user_shipping_free_until,
      welcome_popup: {
        show: showWelcomePopup,
        message: `Por ser usuario nuevo tienes envios gratis por ${this.newUserFreeShippingDays} dias en toda la tienda FastGo.`,
      },
    };
  }

  async getRedeemableProducts(userId: string) {
    const overview = await this.getLoyaltyOverview(userId);
    const pointsBalance = overview.points_balance;

    const products = await this.prisma.catalog_items.findMany({
      where: { is_active: true, stores: { status: 'active' } },
      take: 40,
      orderBy: { created_at: 'desc' },
      include: {
        stores: { select: { id: true, name: true } },
      },
    });

    const items = products.map((p) => {
      const effective = effectivePrice({
        basePrice: p.base_price_amount,
        isOnOffer: p.is_on_offer,
        offerPrice: p.offer_price_amount,
      });
      const pointsRequired = Math.ceil(effective * this.pointsPerSolRedeem);

      return {
        id: p.id,
        name: p.name,
        image_url: p.image_url,
        store_id: p.stores.id,
        store_name: p.stores.name,
        effective_price_soles: Number(effective.toFixed(2)),
        points_required: pointsRequired,
        can_redeem: pointsBalance >= pointsRequired,
      };
    });

    return {
      points_balance: pointsBalance,
      conversion: {
        points_per_1_sol: this.pointsPerSolRedeem,
        points_per_10_soles: 1000,
      },
      items,
    };
  }

  async previewOrderLoyalty(
    userId: string,
    subtotal: number,
    requestedPoints: number,
  ) {
    const overview = await this.getLoyaltyOverview(userId);
    const availablePoints = overview.points_balance;

    const pointsRequested = Math.max(0, Math.floor(requestedPoints || 0));
    const maxBySubtotal = Math.floor(
      Math.max(0, subtotal) * this.pointsPerSolRedeem,
    );
    const redeemPoints = Math.min(
      pointsRequested,
      availablePoints,
      maxBySubtotal,
    );
    const redeemSoles = redeemPoints / this.pointsPerSolRedeem;

    // Reglas de negocio personalizadas para ganar puntos:
    const netTotal = Math.max(0, subtotal - redeemSoles);
    const earnPoints = this.earnedPoints(netTotal);

    return {
      redeem_points: redeemPoints,
      redeem_soles: Number(redeemSoles.toFixed(2)),
      earn_points: earnPoints,
      loyalty: overview,
    };
  }

  private earnedPoints(netSubtotal: number): number {
    return netSubtotal >= 30
      ? 40
      : netSubtotal >= 20
        ? 20
        : netSubtotal >= 10
          ? 10
          : 0;
  }

  async awardPaidOrder(
    tx: Prisma.TransactionClient,
    order: {
      id: string;
      customer_user_id: string;
      subtotal_amount: Prisma.Decimal;
      discount_amount: Prisma.Decimal;
    },
  ) {
    const points = this.earnedPoints(
      Math.max(0, Number(order.subtotal_amount.minus(order.discount_amount))),
    );
    if (!points) return;
    const existing = await tx.loyalty_point_transactions.findFirst({
      where: { order_id: order.id, type: 'earn' },
      select: { id: true },
    });
    if (existing) return;
    await tx.loyalty_point_transactions.create({
      data: {
        user_id: order.customer_user_id,
        order_id: order.id,
        type: 'earn',
        points,
        amount_soles: new Prisma.Decimal(points).div(this.pointsPerSolRedeem),
        description: 'Puntos por pedido entregado y pagado',
      },
    });
    const account = await tx.customer_loyalty_accounts.upsert({
      where: { user_id: order.customer_user_id },
      create: {
        user_id: order.customer_user_id,
        points_balance: points,
        lifetime_points: points,
      },
      update: {
        points_balance: { increment: points },
        lifetime_points: { increment: points },
      },
    });
    await tx.customer_loyalty_accounts.update({
      where: { user_id: order.customer_user_id },
      data: { level: this._levelFromLifetime(account.lifetime_points) },
    });
  }

  resolveDeliveryFee(
    subtotal: number,
    loyalty: { level: string; is_new_user_shipping_active: boolean },
  ) {
    if (loyalty.is_new_user_shipping_active) return 0;
    if (loyalty.level === 'platino') return 0;
    if (
      loyalty.level === 'oro' &&
      subtotal >= this.goldFreeShippingMinSubtotal
    ) {
      return 0;
    }
    return this.standardDeliveryFee;
  }

  /**
   * Actual delivery fee charged. New users (within signup window), Platinum,
   * and Gold from S/ 35 pay 0. All others pay the standard fee.
   */
  async quoteDeliveryFee(
    userId: string,
    subtotal: number,
    client: DbClient = this.prisma,
  ) {
    const safeSubtotal = Math.max(0, Number(subtotal) || 0);
    await this._ensureNewUserWindow(userId, client);
    const overview = await this.getLoyaltyOverview(userId, undefined, client);
    const fee = this.resolveDeliveryFee(safeSubtotal, {
      level: overview.level,
      is_new_user_shipping_active: overview.is_new_user_shipping_active,
    });

    return {
      delivery_fee_amount: fee,
      subtotal: Number(safeSubtotal.toFixed(2)),
      total_amount: Number((safeSubtotal + fee).toFixed(2)),
      currency: 'PEN',
      free_shipping: fee === 0,
    };
  }

  /**
   * Backfills the new-user free shipping window once for accounts registered
   * before welcome accounts were created automatically.
   */
  private async _ensureNewUserWindow(
    userId: string,
    client: DbClient = this.prisma,
  ) {
    const account = await this.ensureAccount(userId, client);
    if (account.new_user_shipping_free_until) return account;

    const user = await client.users.findUnique({
      where: { id: userId },
      select: { created_at: true },
    });
    if (!user) return account;

    const freeUntil = new Date(user.created_at);
    freeUntil.setDate(freeUntil.getDate() + this.newUserFreeShippingDays);
    if (freeUntil.getTime() <= Date.now()) return account;

    await client.customer_loyalty_accounts.update({
      where: { user_id: userId },
      data: { new_user_shipping_free_until: freeUntil },
    });

    return (await this._findAccount(userId, client)) ?? account;
  }
}
