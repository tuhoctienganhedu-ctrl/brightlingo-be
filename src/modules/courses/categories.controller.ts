import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CoursesService } from './courses.service';
import { AuthGuard } from '@/modules/auth/auth.guard';

interface CategoryPayload {
  name?: string;
  slug?: string;
  description?: string;
  display_order?: number;
  product_scope?: 'EBOOK' | 'COURSE' | 'BOTH';
  productScope?: 'EBOOK' | 'COURSE' | 'BOTH';
}

interface CategoryVisibilityPayload {
  is_hidden?: boolean;
  isHidden?: boolean;
}

interface AuthenticatedRequest {
  user?: {
    id?: number | string;
    sub?: number | string;
    name?: string;
    email?: string;
  };
}

@Controller('api/categories')
export class CategoriesController {
  constructor(private readonly coursesService: CoursesService) {}

  @Get()
  async getCategories(
    @Query('includeHidden') includeHidden?: string,
    @Query('productType') productType?: string,
  ) {
    const showHidden = includeHidden === 'true' || includeHidden === '1';
    return this.coursesService.getCategories(showHidden, productType);
  }

  @UseGuards(AuthGuard)
  @Post()
  async createCategory(
    @Body() body: CategoryPayload,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.coursesService.createCategory(body, req?.user);
  }

  @UseGuards(AuthGuard)
  @Put(':id')
  async updateCategory(
    @Param('id') id: string,
    @Body() body: CategoryPayload,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.coursesService.updateCategory(id, body, req?.user);
  }

  @UseGuards(AuthGuard)
  @Patch(':id/visibility')
  async setCategoryVisibility(
    @Param('id') id: string,
    @Body() body: CategoryVisibilityPayload,
    @Req() req: AuthenticatedRequest,
  ) {
    const isHidden = Boolean(body?.is_hidden ?? body?.isHidden ?? false);
    return this.coursesService.setCategoryVisibility(id, isHidden, req?.user);
  }

  @UseGuards(AuthGuard)
  @Delete(':id')
  async deleteCategory(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.coursesService.deleteCategory(id, req?.user);
  }
}
