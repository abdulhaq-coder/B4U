import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class PublicBranchStaffQueryDto {
  @ApiPropertyOptional({
    description: 'Optional Service ID to filter staff members who perform this service',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  serviceId?: string;
}
