import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { Prisma } from '@prisma/client';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Error interno del servidor';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exResponse = exception.getResponse();
      if (typeof exResponse === 'string') {
        message = exResponse;
      } else {
        const detail = (exResponse as { message?: unknown }).message;
        message =
          typeof detail === 'string' ||
          (Array.isArray(detail) &&
            detail.every((entry): entry is string => typeof entry === 'string'))
            ? detail
            : exception.message;
      }
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') {
        status = HttpStatus.CONFLICT;
        message = 'El registro ya existe';
      } else if (exception.code === 'P2025') {
        status = HttpStatus.NOT_FOUND;
        message = 'Registro no encontrado';
      } else if (exception.code === 'P2034') {
        status = HttpStatus.CONFLICT;
        message = 'La operación coincide con otro cambio. Intenta nuevamente';
      } else if (exception.code === 'P2003') {
        status = HttpStatus.CONFLICT;
        message = 'La operación entra en conflicto con un registro relacionado';
      } else if (exception.code === 'P2023') {
        status = HttpStatus.BAD_REQUEST;
        message = 'Identificador inválido';
      } else if (exception.code === 'P2024') {
        status = HttpStatus.SERVICE_UNAVAILABLE;
        message = 'Servicio temporalmente ocupado. Intenta nuevamente';
      }
    }

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        `Unhandled exception (${status})`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    response.status(status).json({
      success: false,
      statusCode: status,
      message,
      timestamp: new Date().toISOString(),
    });
  }
}
