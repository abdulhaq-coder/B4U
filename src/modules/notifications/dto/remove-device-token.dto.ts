import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class RemoveDeviceTokenDto {
  @ApiProperty({
    description: 'Device registration token to remove on logout',
    minLength: 10,
    maxLength: 512,
    example: 'fcm_token_example_1234567890abcdef',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(10)
  @MaxLength(512)
  token!: string;
}
