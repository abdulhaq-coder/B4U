import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class StartConversationDto {
  @ApiProperty({
    description: 'Salon branch ID for the conversation',
    format: 'uuid',
  })
  @IsUUID()
  branchId!: string;

  @ApiPropertyOptional({
    description: 'Target customer user ID (required when initiated by a salon OWNER; ignored for CUSTOMER)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  customerId?: string;
}
