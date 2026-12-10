import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators';
import { StoresService } from './stores.service';
import { ProductSearchDto } from './dto/discovery.dto';

@ApiTags('Products')
@Public()
@Controller('products')
export class ProductsController {
  constructor(private readonly stores: StoresService) {}

  @Get('search')
  search(@Query() query: ProductSearchDto) {
    return this.stores.searchProducts(query);
  }

  @Get('search-index')
  searchIndex() {
    return this.stores.getSearchIndex();
  }

  @Get(':id')
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.stores.getProductDetail(id);
  }
}
