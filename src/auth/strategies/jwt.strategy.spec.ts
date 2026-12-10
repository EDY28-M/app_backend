import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import { JwtStrategy } from './jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';

describe('JwtStrategy', () => {
  const findUnique = jest.fn();
  const strategy = new JwtStrategy(
    new ConfigService({ JWT_SECRET: 'unit-test-secret' }),
    { users: { findUnique } } as unknown as PrismaService,
  );

  beforeEach(() => {
    findUnique.mockReset();
    strategy.clearCache();
    jest.restoreAllMocks();
  });

  it('uses current database permissions instead of old token roles', async () => {
    findUnique.mockResolvedValue({
      id: 'user',
      status: 'active',
      user_roles: [{ roles: { code: 'customer' } }],
    });
    await expect(
      strategy.validate({ sub: 'user', roles: ['admin'] }),
    ).resolves.toMatchObject({ roles: ['customer'] });
  });

  it('rejects inactive accounts', async () => {
    findUnique.mockResolvedValue({ id: 'user', status: 'suspended' });
    await expect(
      strategy.validate({ sub: 'user', roles: ['customer'] }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('caches active user lookups within the 30s TTL and refreshes after expiry', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    findUnique.mockResolvedValue({
      id: 'user-cached',
      email: 'u@example.com',
      phone_e164: null,
      first_name: 'Ana',
      last_name: null,
      status: 'active',
      user_roles: [{ roles: { code: 'customer' } }],
    });

    const first = await strategy.validate({
      sub: 'user-cached',
      roles: ['customer'],
    });
    now += 15_000;
    const second = await strategy.validate({
      sub: 'user-cached',
      roles: ['customer'],
    });

    expect(first).toEqual(second);
    expect(findUnique).toHaveBeenCalledTimes(1);

    // Advance beyond 30s TTL -> must re-query database.
    now += 20_000;
    await strategy.validate({ sub: 'user-cached', roles: ['customer'] });
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('evicts the least-recently-used user once cache reaches 2000 entries', async () => {
    findUnique.mockImplementation(({ where }: { where: { id: string } }) =>
      Promise.resolve({
        id: where.id,
        email: null,
        phone_e164: null,
        first_name: 'U',
        last_name: null,
        status: 'active',
        user_roles: [{ roles: { code: 'customer' } }],
      }),
    );

    for (let i = 0; i < 2_000; i++) {
      await strategy.validate({ sub: `user-${i}`, roles: ['customer'] });
    }
    // Touch user-0 so user-1 becomes the oldest entry.
    await strategy.validate({ sub: 'user-0', roles: ['customer'] });
    expect(findUnique).toHaveBeenCalledTimes(2_000);

    // Inserting user-2000 evicts user-1, keeping user-0 cached.
    await strategy.validate({ sub: 'user-2000', roles: ['customer'] });
    expect(findUnique).toHaveBeenCalledTimes(2_001);

    await strategy.validate({ sub: 'user-0', roles: ['customer'] });
    expect(findUnique).toHaveBeenCalledTimes(2_001);

    await strategy.validate({ sub: 'user-1', roles: ['customer'] });
    expect(findUnique).toHaveBeenCalledTimes(2_002);
  });
});
