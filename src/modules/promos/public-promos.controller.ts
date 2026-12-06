import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AllowIncompleteProfile } from '../../common/decorators/allow-incomplete-profile.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OptionalAuth } from '../../common/decorators/optional-auth.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { ValidatePromoDto } from './dto/validate-promo.dto';
import { PromosService } from './promos.service';

@ApiTags('Public Promo Validation')
@Controller('salons')
export class PublicPromosController {
  constructor(private readonly promosService: PromosService) {}

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post(':branchId/promos/validate')
  @ApiOperation({
    summary: 'Validate a promo code for an approved salon branch and preview discount & final total',
  })
  @ApiResponse({ status: 200, description: 'Promo code valid; returns discount preview' })
  @ApiResponse({ status: 400, description: 'Promo inactive, expired, not started, wrong branch, or min order not met' })
  @ApiResponse({ status: 404, description: 'Salon branch or promo code not found' })
  @ApiResponse({ status: 409, description: 'Promo global usage limit or per-customer limit reached' })
  validatePromo(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: ValidatePromoDto,
    @CurrentUser() viewer?: AuthUser,
  ) {
    return this.promosService.validatePromoForBranch(branchId, dto, viewer);
  }
}
