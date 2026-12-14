import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { UpdateUserDto, AssignRoleDto } from './dto';
import { PaginationDto } from '../common/dto';

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private jwtStrategy: JwtStrategy,
  ) {}

  async getMe(userId: string) {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        email: true,
        phone_e164: true,
        photo_url: true,
        status: true,
        auth_provider: true,
        is_phone_verified: true,
        is_email_verified: true,
        created_at: true,
        user_roles: {
          include: { roles: { select: { code: true, name: true } } },
        },
      },
    });

    if (!user) throw new NotFoundException('Usuario no encontrado');

    return {
      ...user,
      roles: user.user_roles.map((ur) => ({
        code: ur.roles.code,
        name: ur.roles.name,
        scope_type: ur.scope_type,
        scope_id: ur.scope_id,
      })),
      user_roles: undefined,
    };
  }

  async updateMe(userId: string, dto: UpdateUserDto) {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
    });
    if (!user) throw new NotFoundException('Usuario no encontrado');

    const emailChanged = Boolean(dto.email && dto.email !== user.email);
    if (emailChanged) {
      const exists = await this.prisma.users.findUnique({
        where: { email: dto.email },
      });
      if (exists) throw new ConflictException('El email ya está en uso');
    }

    const phoneChanged = Boolean(
      dto.phone_e164 && dto.phone_e164 !== user.phone_e164,
    );
    if (phoneChanged) {
      const exists = await this.prisma.users.findUnique({
        where: { phone_e164: dto.phone_e164 },
      });
      if (exists) throw new ConflictException('El teléfono ya está en uso');
    }

    const updated = await this.prisma.users.update({
      where: { id: userId },
      data: {
        ...(dto.first_name && { first_name: dto.first_name }),
        ...(dto.last_name !== undefined && { last_name: dto.last_name }),
        ...(emailChanged && { email: dto.email, is_email_verified: false }),
        ...(phoneChanged && {
          phone_e164: dto.phone_e164,
          is_phone_verified: false,
        }),
        ...(dto.photo_url !== undefined && { photo_url: dto.photo_url }),
      },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        email: true,
        phone_e164: true,
        photo_url: true,
        status: true,
      },
    });

    return updated;
  }

  /**
   * Permanently deletes/anonymizes the authenticated user's account and
   * revokes all active sessions and push tokens while preserving order history FK integrity.
   */
  async deleteMe(userId: string) {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: { id: true, status: true, deleted_at: true },
    });
    if (!user || user.status === 'deleted' || user.deleted_at) {
      throw new NotFoundException('Usuario no encontrado');
    }

    const now = new Date();
    const activeDeliveries = await this.prisma.deliveries.count({
      where: {
        rider_profiles: { user_id: userId },
        status: {
          in: [
            'pending_assignment',
            'assigned',
            'arrived_pickup',
            'picked_up',
            'on_the_way',
          ],
        },
      },
    });
    if (activeDeliveries > 0) {
      throw new ConflictException(
        'Completa o reasigna tus entregas en curso antes de eliminar tu cuenta',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user_sessions.updateMany({
        where: { user_id: userId, revoked_at: null },
        data: { revoked_at: now },
      });

      await tx.$executeRaw`
        UPDATE user_device_tokens
        SET is_active = false, updated_at = NOW()
        WHERE user_id = ${userId}::uuid AND is_active = true
      `;

      await tx.rider_profiles.updateMany({
        where: { user_id: userId },
        data: {
          is_online: false,
          is_available: false,
          status: 'suspended',
          vehicle_plate: null,
        },
      });

      await tx.carts.deleteMany({ where: { customer_user_id: userId } });
      await tx.customer_favorites.deleteMany({ where: { user_id: userId } });
      await tx.customer_loyalty_accounts.deleteMany({
        where: { user_id: userId },
      });
      await tx.user_roles.deleteMany({ where: { user_id: userId } });
      await tx.customer_profiles.deleteMany({ where: { user_id: userId } });

      // Remove unused addresses; anonymize addresses tied to historical orders or store branches.
      await tx.addresses.deleteMany({
        where: {
          user_id: userId,
          orders: { none: {} },
          store_branches: { none: {} },
        },
      });
      await tx.addresses.updateMany({
        where: { user_id: userId },
        data: {
          user_id: null,
          label: null,
          contact_name: null,
          contact_phone: null,
          is_default: false,
        },
      });

      await tx.users.update({
        where: { id: userId },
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
          deleted_at: now,
        },
      });
    });

    this.jwtStrategy.clearCache(userId);
    return { message: 'Cuenta eliminada correctamente' };
  }

  async findOne(userId: string) {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        email: true,
        phone_e164: true,
        photo_url: true,
        status: true,
        auth_provider: true,
        is_phone_verified: true,
        is_email_verified: true,
        created_at: true,
        user_roles: {
          include: { roles: { select: { code: true, name: true } } },
        },
      },
    });

    if (!user) throw new NotFoundException('Usuario no encontrado');

    return {
      ...user,
      roles: user.user_roles.map((ur) => ({
        code: ur.roles.code,
        name: ur.roles.name,
        scope_type: ur.scope_type,
        scope_id: ur.scope_id,
      })),
      user_roles: undefined,
    };
  }

  async findAll(pagination: PaginationDto) {
    const { page = 1, limit = 20 } = pagination;
    const skip = (page - 1) * limit;

    const [users, total] = await Promise.all([
      this.prisma.users.findMany({
        skip,
        take: limit,
        where: { deleted_at: null },
        select: {
          id: true,
          first_name: true,
          last_name: true,
          email: true,
          phone_e164: true,
          status: true,
          auth_provider: true,
          created_at: true,
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.users.count({ where: { deleted_at: null } }),
    ]);

    return {
      data: users,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async assignRole(userId: string, dto: AssignRoleDto) {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
    });
    if (!user) throw new NotFoundException('Usuario no encontrado');

    const role = await this.prisma.roles.findUnique({
      where: { code: dto.role_code },
    });
    if (!role) throw new NotFoundException(`Rol '${dto.role_code}' no existe`);

    const existing = await this.prisma.user_roles.findFirst({
      where: {
        user_id: userId,
        role_id: role.id,
        scope_type: dto.scope_type,
        scope_id: dto.scope_id || null,
      },
    });
    if (existing) throw new ConflictException('El usuario ya tiene este rol');

    await this.prisma.user_roles.create({
      data: {
        user_id: userId,
        role_id: role.id,
        scope_type: dto.scope_type,
        scope_id: dto.scope_id || null,
      },
    });

    return { message: `Rol '${dto.role_code}' asignado correctamente` };
  }

  async removeRole(userId: string, roleCode: string) {
    const role = await this.prisma.roles.findUnique({
      where: { code: roleCode },
    });
    if (!role) throw new NotFoundException(`Rol '${roleCode}' no existe`);

    const userRole = await this.prisma.user_roles.findFirst({
      where: { user_id: userId, role_id: role.id },
    });
    if (!userRole) throw new NotFoundException('El usuario no tiene este rol');

    await this.prisma.user_roles.delete({ where: { id: userRole.id } });

    return { message: `Rol '${roleCode}' removido correctamente` };
  }
}
