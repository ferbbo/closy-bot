import { IsString, IsOptional, MinLength, IsEnum, Matches } from 'class-validator';
import { Industry } from '@prisma/client';

/**
 * DTO for updating merchant profile (name, industry, merchant phone)
 * Used by PATCH /merchants/me
 */
export class UpdateMerchantDto {
  /**
   * WhatsApp number of the merchant/manager (receives kitchen tickets and alerts, sends commands).
   * International format, with or without "+", spaces or dashes ("+57 300 123 4567").
   * Stored as digits only. Empty string clears it.
   */
  @IsString()
  @IsOptional()
  @Matches(/^$|^\+?[\d\s-]{8,20}$/, {
    message:
      'whatsappNumber must be an international phone number with country code, e.g. +573001234567',
  })
  whatsappNumber?: string;

  @IsString()
  @IsOptional()
  @MinLength(1, { message: 'Name must not be empty' })
  name?: string;

  @IsEnum(Industry, { message: 'Invalid industry value' })
  @IsOptional()
  industry?: Industry | null;
}
