import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Business, BusinessDocument } from '../businesses/business.schema';
import { Booking, BookingDocument } from '../bookings/booking.schema';
import { Provider, ProviderDocument } from '../providers/provider.schema';
import { CrewCheckin, CrewCheckinDocument } from './crew-checkin.schema';

@Injectable()
export class CrewService {
  constructor(
    @InjectModel(Provider.name) private readonly providers: Model<ProviderDocument>,
    @InjectModel(Business.name) private readonly businesses: Model<BusinessDocument>,
    @InjectModel(Booking.name) private readonly bookings: Model<BookingDocument>,
    @InjectModel(CrewCheckin.name) private readonly checkins: Model<CrewCheckinDocument>,
  ) {}

  async portal(token: string, dateInput?: string) {
    const provider = await this.providers.findOne({ crewToken: token, isActive: true }).lean().exec();
    if (!provider) throw new NotFoundException('This crew link is not valid.');
    const date = dateInput && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)
      ? dateInput
      : new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const from = new Date(`${date}T00:00:00+01:00`);
    const to = new Date(`${date}T23:59:59.999+01:00`);
    const business = await this.businesses.findById(provider.businessId).select('name slug whatsappNumber publicPhone').lean().exec();
    const jobs = await this.bookings.find({
      businessId: provider.businessId,
      startAt: { $gte: from, $lte: to },
      $or: [{ providerId: String(provider._id) }, { workerIds: String(provider._id) }],
      status: { $in: ['pending', 'confirmed', 'completed'] },
    }).sort({ startAt: 1 }).lean().exec();
    const existing = await this.checkins.find({ providerId: String(provider._id), workDate: date }).lean().exec();
    const checkinMap = new Map(existing.map((row) => [row.bookingId, row]));
    return {
      provider: { id: String(provider._id), name: provider.name },
      business,
      date,
      jobs: jobs.map((job) => ({
        id: String(job._id), bookingNumber: job.bookingNumber, serviceName: job.serviceName,
        startAt: job.startAt, endAt: job.endAt, location: job.location, roomNumber: job.roomNumber,
        quantity: job.quantity || 1, quantityLabel: job.quantityLabel || '',
        customerName: String(job.customerName || '').split(' ')[0], status: job.status,
        amountKobo: (job.workerBreakdown || []).find((worker: any) => worker.providerId === String(provider._id))?.amountKobo || 0,
        checkin: checkinMap.get(String(job._id)) || null,
      })),
    };
  }

  async checkin(token: string, dto: { bookingId: string; partnerProviderId?: string; note?: string }) {
    const provider = await this.providers.findOne({ crewToken: token, isActive: true }).lean().exec();
    if (!provider) throw new NotFoundException('This crew link is not valid.');
    const booking = await this.bookings.findOne({
      _id: dto.bookingId, businessId: provider.businessId,
      $or: [{ providerId: String(provider._id) }, { workerIds: String(provider._id) }],
    }).lean().exec();
    if (!booking) throw new NotFoundException('That job is not assigned to you.');
    const workDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(booking.startAt));
    let partner: any = null;
    if (dto.partnerProviderId) {
      if (dto.partnerProviderId === String(provider._id)) throw new BadRequestException('Choose a different co-worker.');
      partner = await this.providers.findOne({ _id: dto.partnerProviderId, businessId: provider.businessId, isActive: true }).lean().exec();
      if (!partner) throw new BadRequestException('Choose a valid co-worker.');
    }
    const checkin = await this.checkins.findOneAndUpdate(
      { providerId: String(provider._id), bookingId: String(booking._id) },
      { $set: {
        businessId: provider.businessId, providerName: provider.name, bookingNumber: booking.bookingNumber,
        workDate, partnerProviderId: partner ? String(partner._id) : null,
        partnerProviderName: partner?.name || null, note: (dto.note || '').slice(0, 300), status: 'pending',
      }, $setOnInsert: { amountKobo: 0 } },
      { new: true, upsert: true },
    ).lean().exec();
    return { checkin };
  }

  async list(businessId: string, date?: string) {
    const filter: Record<string, unknown> = { businessId };
    if (date) filter.workDate = date;
    return this.checkins.find(filter).sort({ createdAt: -1 }).limit(200).lean().exec();
  }

  async setStatus(businessId: string, id: string, status: 'approved' | 'rejected') {
    const checkin = await this.checkins.findOneAndUpdate({ _id: id, businessId }, { $set: { status } }, { new: true }).lean().exec();
    if (!checkin) throw new NotFoundException('Crew check-in not found.');
    if (status === 'approved') {
      const booking = await this.bookings.findOne({ _id: checkin.bookingId, businessId }).select('providerId workerIds workerCount status').lean().exec();
      if (booking && !['completed', 'cancelled', 'no_show'].includes(booking.status)) {
        await this.bookings.updateOne({ _id: booking._id, businessId }, { $set: {
          workerCount: checkin.partnerProviderId ? 2 : 1,
          workerIds: [checkin.providerId, ...(checkin.partnerProviderId ? [checkin.partnerProviderId] : [])],
        } }).exec();
      }
    }
    return checkin;
  }
}
