import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreateAddressDto, UpdateAddressDto } from './dto';

@Injectable()
export class AddressesService {
  constructor(private prisma: PrismaService) {}

  async create(userId: string, dto: CreateAddressDto) {
    return this.prisma.$transaction(
      async (tx) => {
        if (dto.is_default) {
          await tx.addresses.updateMany({
            where: { user_id: userId, is_default: true },
            data: { is_default: false },
          });
        }

        const address = await tx.addresses.create({
          data: {
            user_id: userId,
            label: dto.label,
            contact_name: dto.contact_name,
            contact_phone: dto.contact_phone,
            country_code: dto.country_code || 'PE',
            region: dto.region,
            province: dto.province,
            district: dto.district,
            city: dto.city,
            address_line1: dto.address_line1,
            address_line2: dto.address_line2,
            reference: dto.reference,
            latitude: dto.latitude,
            longitude: dto.longitude,
            is_default: dto.is_default || false,
          },
        });

        return address;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async findAllByUser(userId: string) {
    return this.prisma.addresses.findMany({
      where: { user_id: userId },
      orderBy: [{ is_default: 'desc' }, { created_at: 'desc' }],
    });
  }

  async update(userId: string, addressId: string, dto: UpdateAddressDto) {
    await this.findAndVerifyOwnership(userId, addressId);

    return this.prisma.$transaction(
      async (tx) => {
        if (dto.is_default) {
          await tx.addresses.updateMany({
            where: { user_id: userId, is_default: true },
            data: { is_default: false },
          });
        }

        return tx.addresses.update({
          where: { id: addressId, user_id: userId },
          data: {
            ...(dto.label !== undefined && { label: dto.label }),
            ...(dto.contact_name !== undefined && {
              contact_name: dto.contact_name,
            }),
            ...(dto.contact_phone !== undefined && {
              contact_phone: dto.contact_phone,
            }),
            ...(dto.country_code && { country_code: dto.country_code }),
            ...(dto.region && { region: dto.region }),
            ...(dto.province && { province: dto.province }),
            ...(dto.district && { district: dto.district }),
            ...(dto.city && { city: dto.city }),
            ...(dto.address_line1 && { address_line1: dto.address_line1 }),
            ...(dto.address_line2 !== undefined && {
              address_line2: dto.address_line2,
            }),
            ...(dto.reference !== undefined && { reference: dto.reference }),
            ...(dto.latitude !== undefined && { latitude: dto.latitude }),
            ...(dto.longitude !== undefined && { longitude: dto.longitude }),
            ...(dto.is_default !== undefined && { is_default: dto.is_default }),
          },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async remove(userId: string, addressId: string) {
    await this.findAndVerifyOwnership(userId, addressId);
    try {
      await this.prisma.addresses.delete({ where: { id: addressId } });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2003'
      ) {
        throw new ConflictException(
          'No se puede eliminar una dirección usada en pedidos',
        );
      }
      throw err;
    }
    return { message: 'Dirección eliminada correctamente' };
  }

  async setDefault(userId: string, addressId: string) {
    await this.findAndVerifyOwnership(userId, addressId);

    const [, updated] = await this.prisma.$transaction(
      [
        this.prisma.addresses.updateMany({
          where: { user_id: userId, is_default: true },
          data: { is_default: false },
        }),

        this.prisma.addresses.update({
          where: { id: addressId, user_id: userId },
          data: { is_default: true },
        }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    return updated;
  }

  private async findAndVerifyOwnership(userId: string, addressId: string) {
    const address = await this.prisma.addresses.findUnique({
      where: { id: addressId },
    });

    if (!address) throw new NotFoundException('Dirección no encontrada');
    if (address.user_id !== userId) {
      throw new ForbiddenException('No tienes acceso a esta dirección');
    }

    return address;
  }
}
