import { Controller, Post, Get, Param, Body, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { OrdersService } from './orders.service';
import { CreateOrderDto } from './dto/create-order.dto';

@Controller('api/orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  // Tạo đơn hàng mới và khởi tạo liên kết thanh toán VietQR
  @Post()
  async createOrder(@Body() createOrderDto: CreateOrderDto) {
    return this.ordersService.create(createOrderDto);
  }

  // Khách hàng kiểm tra trạng thái thanh toán đơn hàng (Polling ở Bước 2)
  @Get(':id/status')
  async getOrderPaymentStatus(@Param('id') orderId: string, @Query('email') email?: string) {
    return this.ordersService.getStatus(orderId, email);
  }

  // Tải trực tiếp tài liệu xuống thiết bị (Laptop / Mobile) - Bảo mật N-01: xác minh qua orderId bí mật khi đơn PAID
  @Get(':id/download')
  async downloadOrderResource(
    @Param('id') orderId: string,
    @Res() res: Response,
  ) {
    return this.ordersService.downloadResource(orderId, res);
  }

  // Khách hàng hủy thanh toán hoặc chuyển về từ cổng PayOS Cancel
  @Post([':id/cancel', ':id/cancel-payment'])
  async cancelOrder(@Param('id') orderId: string, @Body() body?: { reason?: string }) {
    return this.ordersService.cancel(orderId, body?.reason);
  }
}
