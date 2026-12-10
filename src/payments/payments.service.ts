import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LoyaltyService } from '../loyalty/loyalty.service';

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly loyalty: LoyaltyService,
  ) {}

  methods() {
    // Only expose methods with a real implemented workflow.
    return this.prisma.payment_methods.findMany({
      where: { is_active: true, code: 'cash' },
      select: { id: true, code: true, name: true },
    });
  }

  async confirmCash(
    actorId: string,
    orderId: string,
    paymentId: string,
    receivedAmount: number,
  ) {
    return this.prisma.$transaction(
      async (tx) => {
        const admin = await tx.user_roles.findFirst({
          where: {
            user_id: actorId,
            scope_type: 'platform',
            roles: { code: 'admin' },
            users: { status: 'active' },
          },
          select: { id: true },
        });
        if (!admin)
          throw new ForbiddenException(
            'Se requiere un administrador de plataforma',
          );
        const payment = await tx.payments.findFirst({
          where: {
            id: paymentId,
            order_id: orderId,
            payment_methods: { code: 'cash' },
          },
          include: { orders: true },
        });
        if (!payment)
          throw new NotFoundException('Pago en efectivo no encontrado');
        if (payment.orders.status !== 'delivered')
          throw new ConflictException('El pedido debe estar entregado');
        const amount = new Prisma.Decimal(receivedAmount);
        if (
          !amount.equals(payment.amount) ||
          !amount.equals(payment.orders.total_amount)
        )
          throw new BadRequestException(
            'El monto recibido no coincide con el total del pedido',
          );
        if (
          payment.status === 'paid' &&
          payment.orders.payment_status === 'paid'
        )
          return {
            id: payment.id,
            status: payment.status,
            paid_at: payment.paid_at,
            amount: payment.amount,
          };
        if (
          payment.status !== 'pending' ||
          payment.orders.payment_status !== 'pending'
        )
          throw new ConflictException('El pago no está pendiente');
        const now = new Date();
        const orderChanged = await tx.orders.updateMany({
          where: {
            id: orderId,
            status: 'delivered',
            payment_status: 'pending',
          },
          data: { payment_status: 'paid', updated_at: now },
        });
        if (orderChanged.count !== 1)
          throw new ConflictException('El pedido cambió');
        const updated = await tx.payments.update({
          where: { id: paymentId, status: 'pending' },
          data: { status: 'paid', paid_at: now, updated_at: now },
          select: { id: true, status: true, paid_at: true, amount: true },
        });
        await tx.$executeRaw`INSERT INTO cash_payment_confirmations (payment_id, confirmed_by) VALUES (${paymentId}::uuid, ${actorId}::uuid)`;
        await this.loyalty.awardPaidOrder(tx, payment.orders);
        return updated;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async selectCash(userId: string, orderId: string, methodId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const order = await tx.orders.findFirst({
          where: { id: orderId, customer_user_id: userId },
          select: {
            id: true,
            status: true,
            payment_status: true,
            total_amount: true,
          },
        });
        if (!order) throw new NotFoundException('Pedido no encontrado');
        if (
          order.payment_status !== 'pending' ||
          ![
            'accepted_by_store',
            'pending_store_acceptance',
            'created',
            'preparing',
          ].includes(order.status)
        )
          throw new ConflictException(
            'El pedido no admite cambiar el método de pago',
          );
        const method = await tx.payment_methods.findFirst({
          where: { id: methodId, code: 'cash', is_active: true },
          select: { id: true },
        });
        if (!method)
          throw new BadRequestException('Método de pago no disponible');
        // Serialize competing selections through the order row.
        const locked = await tx.orders.updateMany({
          where: {
            id: order.id,
            status: order.status,
            payment_status: 'pending',
          },
          data: { updated_at: new Date() },
        });
        if (locked.count !== 1)
          throw new ConflictException('El pedido cambió; vuelve a consultar');
        const existing = await tx.payments.findFirst({
          where: { order_id: order.id, status: { in: ['pending', 'paid'] } },
        });
        if (existing) {
          if (existing.payment_method_id !== method.id)
            throw new ConflictException('El pedido ya tiene otro pago');
          return existing;
        }
        return tx.payments.create({
          data: {
            order_id: order.id,
            payment_method_id: method.id,
            status: 'pending',
            amount: order.total_amount,
          },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }
}
