import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { schemaOptions } from '../../common/schemas/schema-options';
export type CrewCheckinDocument = HydratedDocument<CrewCheckin>;
@Schema(schemaOptions('crew_checkins'))
export class CrewCheckin {
  createdAt: Date; updatedAt: Date;
  @Prop({ type: String, required: true, index: true }) businessId: string;
  @Prop({ type: String, required: true, index: true }) providerId: string;
  @Prop({ type: String, required: true }) providerName: string;
  @Prop({ type: String, required: true, index: true }) bookingId: string;
  @Prop({ type: String, required: true }) bookingNumber: string;
  @Prop({ type: String, required: true }) workDate: string;
  @Prop({ type: String, default: null }) partnerProviderId: string | null;
  @Prop({ type: String, default: null }) partnerProviderName: string | null;
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: Number, default: 0 }) amountKobo: number;
  @Prop({ type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true }) status: 'pending' | 'approved' | 'rejected';
}
export const CrewCheckinSchema = SchemaFactory.createForClass(CrewCheckin);
CrewCheckinSchema.index({ providerId: 1, bookingId: 1 }, { unique: true });
CrewCheckinSchema.index({ businessId: 1, workDate: 1, createdAt: -1 });
