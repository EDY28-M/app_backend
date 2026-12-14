import {
  BadRequestException,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { StoresService } from './stores.service';
import { Public } from '../common/decorators';
import { NearbyStoresDto } from './dto/discovery.dto';

@ApiTags('Stores')
@Controller('stores')
export class StoresController {
  constructor(private readonly storesService: StoresService) {}

  private parseLimit(
    limit: string | undefined,
    defaultLimit?: number,
    field = 'limit',
  ): number {
    if (limit === undefined) {
      if (defaultLimit !== undefined) return defaultLimit;
      throw new BadRequestException(`${field} debe ser un entero positivo`);
    }
    const value = Number(limit);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new BadRequestException(`${field} debe ser un entero positivo`);
    }
    return Math.min(value, 100);
  }

  @Public()
  @Get('nearby')
  nearby(@Query() query: NearbyStoresDto) {
    return this.storesService.findNearby(query);
  }

  @Public()
  @Get(':id/branches')
  branches(@Param('id', ParseUUIDPipe) id: string) {
    return this.storesService.getBranches(id);
  }

  @Public()
  @Get('categories')
  @ApiOperation({ summary: 'Listar categorías de negocio' })
  getCategories() {
    return this.storesService.getCategories();
  }

  @Public()
  @Get('popular')
  @ApiOperation({ summary: 'Tiendas populares cerca' })
  findPopular(@Query('category') category?: string) {
    return this.storesService.findPopular(category);
  }

  @Public()
  @Get('popular-products')
  @ApiOperation({ summary: 'Productos populares' })
  findPopularProducts(
    @Query('limit') limit?: string,
    @Query('per_store') perStore?: string,
  ) {
    return this.storesService.findPopularProducts(
      this.parseLimit(limit, 20),
      perStore === undefined
        ? undefined
        : Math.min(this.parseLimit(perStore, undefined, 'per_store'), 15),
    );
  }

  @Public()
  @Get('offers')
  @ApiOperation({ summary: 'Productos en oferta' })
  getOffers(@Query('limit') limit?: string) {
    return this.storesService.getOffers(this.parseLimit(limit, 30));
  }

  @Public()
  @Get('offers/summary')
  @ApiOperation({ summary: 'Totales reales de ofertas por tienda' })
  getOffersSummary() {
    return this.storesService.getOffersSummary();
  }

  @Public()
  @Get('catalog')
  @ApiOperation({ summary: 'Obtener catálogo de sucursal' })
  getCatalog(
    @Query('store_id', new ParseUUIDPipe()) storeId: string,
    @Query('branch_id', new ParseUUIDPipe()) branchId: string,
    @Query('category_id', new ParseUUIDPipe({ optional: true }))
    categoryId?: string,
  ) {
    return this.storesService.getCatalogItems(storeId, branchId, categoryId);
  }

  @Public()
  @Get('products/by-category/:categoryCode')
  @ApiOperation({ summary: 'Obtener productos por categoría' })
  getcategoryProducts(
    @Param('categoryCode') categoryCode: string,
    @Query('limit') limit?: string,
  ) {
    return this.storesService.getProductsByCategory(
      categoryCode,
      this.parseLimit(limit, 20),
    );
  }

  @Public()
  @Get('by-slug/:slug')
  @ApiOperation({ summary: 'Obtener tienda por slug' })
  findOne(@Param('slug') slug: string) {
    return this.storesService.findOne(slug);
  }

  @Public()
  @Get(':id/product-categories')
  @ApiOperation({ summary: 'Obtener categorías de productos de una tienda' })
  getStoreProductCategories(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.storesService.getStoreProductCategories(id);
  }
}
