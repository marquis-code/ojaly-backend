import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { schemaOptions } from '../../common/schemas/schema-options';
export type WalletLedgerDocument = HydratedDocument<WalletLedgerEntry>;
@Schema(schemaOptions('wallet_ledger'))
export class WalletLedgerEntry {
  createdAt: Date; updatedAt: Date;
  @Prop({ type: String, required: true, index: true }) businessId: string;
  @Prop({ type: String, required: true }) type: string;
  @Prop({ type: String, enum: ['credit', 'debit'], required: true }) direction: 'credit' | 'debit';
  @Prop({ type: Number, required: true }) amountKobo: number;
  @Prop({ type: String, required: true }) description: string;
  @Prop({ type: String, default: null }) reference: string | null;
  @Prop({ type: Number, default: 0 }) balanceAfterKobo: number;
}
export const WalletLedgerSchema = SchemaFactory.createForClass(WalletLedgerEntry);
WalletLedgerSchema.index({ businessId: 1, createdAt: -1 });
WalletLedgerSchema.index({ businessId: 1, reference: 1 });
