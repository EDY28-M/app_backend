import { ConflictException, NotFoundException } from '@nestjs/common';
import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';

describe('UsersService.deleteMe', () => {
  const tx = {
    user_sessions: { updateMany: jest.fn() },
    $executeRaw: jest.fn(),
    rider_profiles: { updateMany: jest.fn() },
    carts: { deleteMany: jest.fn() },
    customer_favorites: { deleteMany: jest.fn() },
    customer_loyalty_accounts: { deleteMany: jest.fn() },
    user_roles: { deleteMany: jest.fn() },
    customer_profiles: { deleteMany: jest.fn() },
    addresses: { deleteMany: jest.fn(), updateMany: jest.fn() },
    users: { update: jest.fn() },
  };
  const prisma = {
    users: { findUnique: jest.fn() },
    deliveries: { count: jest.fn() },
    $transaction: jest.fn((cb: (client: typeof tx) => Promise<unknown>) =>
      cb(tx),
    ),
  };
  const jwtStrategy = { clearCache: jest.fn() };
  const service = new UsersService(
    prisma as unknown as PrismaService,
    jwtStrategy as unknown as JwtStrategy,
  );

  beforeEach(() => jest.clearAllMocks());

  it('anonymizes user PII, revokes sessions/tokens, disables rider profile, and clears JWT cache', async () => {
    prisma.users.findUnique.mockResolvedValue({
      id: 'user-1',
      status: 'active',
      deleted_at: null,
    });
    prisma.deliveries.count.mockResolvedValue(0);

    const result = await service.deleteMe('user-1');

    expect(result).toEqual({ message: 'Cuenta eliminada correctamente' });
    expect(tx.user_sessions.updateMany).toHaveBeenCalledWith({
      where: { user_id: 'user-1', revoked_at: null },
      data: { revoked_at: expect.any(Date) as Date },
    });
    expect(tx.rider_profiles.updateMany).toHaveBeenCalledWith({
      where: { user_id: 'user-1' },
      data: {
        is_online: false,
        is_available: false,
        status: 'suspended',
        vehicle_plate: null,
      },
    });
    expect(tx.addresses.deleteMany).toHaveBeenCalledWith({
      where: {
        user_id: 'user-1',
        orders: { none: {} },
        store_branches: { none: {} },
      },
    });
    expect(tx.users.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: {
        first_name: 'Cuenta eliminada',
        last_name: null,
        email: null,
        phone_e164: null,
        password_hash: null,
        google_sub: null,
        apple_sub: null,
        photo_url: null,
        is_phone_verified: false,
        is_email_verified: false,
        status: 'deleted',
        deleted_at: expect.any(Date) as Date,
      },
    });
    expect(jwtStrategy.clearCache).toHaveBeenCalledWith('user-1');
  });

  it('rejects deletion when user has active rider deliveries', async () => {
    prisma.users.findUnique.mockResolvedValue({
      id: 'rider-1',
      status: 'active',
      deleted_at: null,
    });
    prisma.deliveries.count.mockResolvedValue(1);

    await expect(service.deleteMe('rider-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('throws NotFoundException if user is already deleted or missing', async () => {
    prisma.users.findUnique.mockResolvedValue(null);
    await expect(service.deleteMe('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
