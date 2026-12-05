import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import PDFDocument from 'pdfkit';
import { Sale, SaleDocument } from '../sales/sale.schema';
import { Expense, ExpenseDocument } from '../expenses/expense.schema';
import { Product, ProductDocument } from '../products/product.schema';
import { Debt, DebtDocument } from '../debts/debt.schema';
import { Customer, CustomerDocument } from '../customers/customer.schema';
import { Business, BusinessDocument } from '../businesses/business.schema';
import { PlansService } from '../plans/plans.service';
import { resolveDateRange, humanRangeLabel, DateRangePreset } from '../../common/utils/dates';
import { formatNaira, percentChange } from '../../common/utils/money';
import { ReportQueryDto } from './dto/report.dto';
import { OJALY_LOGO_LIGHT_BASE64 } from './brand-logo';

interface PeriodTotals {
  revenueKobo: number;
  cogsKobo: number;
  expensesKobo: number;
  grossProfitKobo: number;
  profitKobo: number;
  salesCount: number;
}

@Injectable()
export class ReportsService {
  constructor(
    @InjectModel(Sale.name) private readonly sales: Model<SaleDocument>,
    @InjectModel(Expense.name) private readonly expenses: Model<ExpenseDocument>,
    @InjectModel(Product.name) private readonly products: Model<ProductDocument>,
    @InjectModel(Debt.name) private readonly debts: Model<DebtDocument>,
    @InjectModel(Customer.name) private readonly customers: Model<CustomerDocument>,
    @InjectModel(Business.name) private readonly businesses: Model<BusinessDocument>,
    private readonly plans: PlansService,
  ) {}

  async dashboard(businessId: string, query: ReportQueryDto) {
    const preset = (query.range || 'month') as DateRangePreset;
    if (preset === 'custom' && (!query.from || !query.to)) {
      throw new BadRequestException('Choose a start and end date.');
    }
    const range = resolveDateRange(preset, query.from, query.to);
    const business = await this.businesses.findById(businessId).lean().exec();
    if (!business) throw new BadRequestException('Business not found.');

    const [totals, previous, expensesByCategory, chart, bestSellers, debts, stock, customersCount, recentSales, newCustomers] =
      await Promise.all([
        this.periodTotals(businessId, range.from, range.to),
        this.periodTotals(businessId, range.previousFrom, range.previousTo),
        this.expensesByCategory(businessId, range.from, range.to),
        this.chart(businessId, range.from, range.to),
        this.bestSellers(businessId, range.from, range.to),
        this.debtTotals(businessId),
        this.stockTotals(businessId),
        this.customers.countDocuments({ businessId }).exec(),
        this.sales.find({ businessId }).sort({ soldAt: -1 }).limit(5).lean().exec(),
        this.customers.countDocuments({ businessId, createdAt: { $gte: range.from, $lte: range.to } }).exec(),
      ]);

    const slowMovers = await this.slowMovers(businessId);
    const margin = totals.revenueKobo > 0 ? Math.round((totals.profitKobo / totals.revenueKobo) * 1000) / 10 : 0;
    const planInfo = await this.plans.getPlanForBusiness(businessId);
    const comparison = {
      revenuePercent: percentChange(totals.revenueKobo, previous.revenueKobo),
      profitPercent: percentChange(totals.profitKobo, previous.profitKobo),
      expensesPercent: percentChange(totals.expensesKobo, previous.expensesKobo),
      salesPercent: percentChange(totals.salesCount, previous.salesCount),
    };
    return {
      range: {
        preset,
        from: range.from,
        to: range.to,
        label: range.label,
        human: humanRangeLabel(range),
        previousFrom: range.previousFrom,
        previousTo: range.previousTo,
      },
      summary: {
        ...totals,
        profitMargin: margin,
        comparison,
      },
      previousSummary: previous,
      expensesByCategory,
      chart,
      bestSellers,
      slowMovers,
      debts,
      stock,
      customers: { total: customersCount, new: newCustomers },
      recentSales,
      insights: this.buildInsights({ totals, previous, comparison, debts, stock, bestSellers, businessName: business.name, rangeLabel: range.label }),
      capabilities: {
        advancedReports: planInfo.entitlements.advancedReports,
        csvExport: planInfo.entitlements.csvExport,
        pdfExport: planInfo.entitlements.pdfExport,
        planName: planInfo.plan.name,
      },
    };
  }

  async exportCsv(businessId: string, query: ReportQueryDto): Promise<{ filename: string; csv: string }> {
    await this.plans.assertFeature(businessId, 'csvExport');
    const data = await this.exportData(businessId, query);
    const escape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines: string[] = [];
    lines.push('OJALY BUSINESS REPORT');
    lines.push(`${escape(data.business.name)},${escape(data.rangeLabel)}`);
    lines.push('');
    lines.push('SUMMARY');
    lines.push('Metric,Amount (NGN)');
    lines.push(`Revenue,${(data.summary.revenueKobo / 100).toFixed(2)}`);
    lines.push(`Cost of goods,${(data.summary.cogsKobo / 100).toFixed(2)}`);
    lines.push(`Expenses,${(data.summary.expensesKobo / 100).toFixed(2)}`);
    lines.push(`Gross profit,${(data.summary.grossProfitKobo / 100).toFixed(2)}`);
    lines.push(`Net profit,${(data.summary.profitKobo / 100).toFixed(2)}`);
    lines.push(`Sales count,${data.summary.salesCount}`);
    lines.push('');
    lines.push('SALES');
    lines.push('Sale number,Date,Customer,Items,Revenue (NGN),Cost (NGN),Profit (NGN),Payment status');
    for (const s of data.sales) {
      lines.push([
        s.saleNumber,
        new Date(s.soldAt).toISOString(),
        s.customerName,
        s.items.map((i) => `${i.quantity}x ${i.name}`).join(' | '),
        (s.totalKobo / 100).toFixed(2),
        (s.costKobo / 100).toFixed(2),
        (s.grossProfitKobo / 100).toFixed(2),
        s.paymentStatus,
      ].map(escape).join(','));
    }
    lines.push('');
    lines.push('EXPENSES');
    lines.push('Date,Category,Description,Amount (NGN)');
    for (const e of data.expenses) {
      lines.push([new Date(e.date).toISOString().slice(0, 10), e.category, e.notes, (e.amountKobo / 100).toFixed(2)].map(escape).join(','));
    }
    lines.push('');
    lines.push('BEST SELLERS');
    lines.push('Product,Units sold,Revenue (NGN)');
    for (const b of data.bestSellers) {
      lines.push([b.name, b.quantity, (b.revenueKobo / 100).toFixed(2)].map(escape).join(','));
    }
    return { filename: `ojaly-report-${new Date().toISOString().slice(0, 10)}.csv`, csv: lines.join('\n') };
  }

  async exportPdf(businessId: string, query: ReportQueryDto): Promise<Buffer> {
    await this.plans.assertFeature(businessId, 'pdfExport');
    const data = await this.exportData(businessId, query);
    const businessLogo = await this.fetchImage(data.business.logoUrl);
    const brandLogo = Buffer.from(OJALY_LOGO_LIGHT_BASE64, 'base64');
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const W = doc.page.width;
      const ink = '#06231A'; const deep = '#0B3D2E'; const orange = '#FF5A1F';
      const cream = '#FBF7EF'; const muted = '#5F6B64'; const line = '#E2DDD2'; const green = '#0B8A5A';
      const money = (value: number) => formatNaira(value || 0).replace('₦', 'NGN ');
      const summary = data.summary;
      const margin = 40; const contentW = W - margin * 2;

      // PAGE 1 — cover header and performance
      doc.rect(0, 0, W, 154).fill(ink);
      doc.rect(0, 150, W, 4).fill(orange);
      try { doc.image(brandLogo, margin, 30, { height: 25 }); } catch { doc.fillColor(cream).font('Helvetica-Bold').fontSize(20).text('ojaly.', margin, 28); }
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(7.5).text('BUSINESS REPORT', margin, 63, { characterSpacing: 1.5 });
      // business identity
      const logoSize = 58; const logoX = W - margin - logoSize; const logoY = 28;
      doc.roundedRect(logoX, logoY, logoSize, logoSize, 12).fill('#FFFFFF');
      if (businessLogo) {
        doc.save(); doc.roundedRect(logoX + 4, logoY + 4, logoSize - 8, logoSize - 8, 9).clip();
        try { doc.image(businessLogo, logoX + 4, logoY + 4, { fit: [logoSize - 8, logoSize - 8], align: 'center', valign: 'center' }); } catch { /* fallback below */ }
        doc.restore();
      }
      if (!businessLogo) doc.fillColor(deep).font('Helvetica-Bold').fontSize(18).text(data.business.name.slice(0, 2).toUpperCase(), logoX, logoY + 20, { width: logoSize, align: 'center' });
      doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(18).text(data.business.name, margin, 96, { width: contentW, align: 'right', ellipsis: true });
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(8.5).text(data.rangeLabel, margin, 120, { width: contentW, align: 'right' });

      // Executive summary
      const narrative = summary.salesCount
        ? `${data.business.name} recorded ${summary.salesCount} completed sale${summary.salesCount === 1 ? '' : 's'} in ${data.rangeLabel}. Revenue reached ${money(summary.revenueKobo)} and the business retained ${money(summary.profitKobo)} after ${money(summary.expensesKobo)} in recorded expenses.`
        : `${data.business.name} has no completed sales recorded for ${data.rangeLabel}. This report will update as soon as sales are recorded in Ojaly.`;
      doc.fillColor(orange).font('Helvetica-Bold').fontSize(7).text('EXECUTIVE SUMMARY', margin, 177, { characterSpacing: 1.2 });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(17).text(summary.salesCount ? 'A clear view of the business.' : 'Waiting for the first sale.', margin, 194, { width: contentW });
      doc.fillColor(muted).font('Helvetica').fontSize(9).text(narrative, margin, 221, { width: contentW, lineGap: 3 });

      // KPI cards
      const cards = [
        ['REVENUE', money(summary.revenueKobo), ink],
        ['NET PROFIT', money(summary.profitKobo), summary.profitKobo >= 0 ? green : '#B42318'],
        ['EXPENSES', money(summary.expensesKobo), ink],
        ['COMPLETED SALES', String(summary.salesCount), ink],
      ];
      const cardW = (contentW - 18) / 4; const cardY = 266;
      cards.forEach(([label, value, color], i) => {
        const x = margin + i * (cardW + 6);
        doc.roundedRect(x, cardY, cardW, 78, 10).fill('#FFFFFF').lineWidth(0.6).strokeColor(line).stroke();
        doc.fillColor(muted).font('Helvetica-Bold').fontSize(6.5).text(label, x + 12, cardY + 13, { characterSpacing: 0.8 });
        doc.fillColor(color).font('Helvetica-Bold').fontSize(cardW > 120 ? 16 : 13).text(value, x + 12, cardY + 33, { width: cardW - 24, ellipsis: true });
      });

      // Revenue trend chart
      doc.fillColor(orange).font('Helvetica-Bold').fontSize(7).text('REVENUE TREND', margin, 370, { characterSpacing: 1.2 });
      doc.fillColor(muted).font('Helvetica').fontSize(8).text('Daily completed sales in this period', margin + 92, 370);
      const chartTop = 392; const chartBottom = 486; const chartLeft = margin; const chartRight = W - margin; const chartW = chartRight - chartLeft;
      doc.moveTo(chartLeft, chartBottom).lineTo(chartRight, chartBottom).lineWidth(0.7).strokeColor(line).stroke();
      const dayMap = new Map<string, number>();
      for (const sale of data.sales) {
        const key = new Date(sale.soldAt).toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
        dayMap.set(key, (dayMap.get(key) || 0) + (sale.totalKobo || 0));
      }
      const days = [...dayMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-14);
      const maxDay = Math.max(1, ...days.map(([, value]) => value));
      if (days.length) {
        const barSlot = chartW / days.length; const barW = Math.min(24, barSlot * 0.58);
        days.forEach(([day, value], i) => {
          const h = Math.max(3, (value / maxDay) * (chartBottom - chartTop - 12));
          const x = chartLeft + i * barSlot + (barSlot - barW) / 2;
          doc.roundedRect(x, chartBottom - h, barW, h, 3).fill(i === days.length - 1 ? orange : '#DDEBE2');
          if (i === 0 || i === days.length - 1) doc.fillColor(muted).font('Helvetica').fontSize(6.5).text(new Date(`${day}T12:00:00`).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }), x - 8, chartBottom + 6, { width: barW + 16, align: 'center' });
        });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(8).text(`Peak day ${money(maxDay)}`, chartRight - 110, chartTop, { width: 110, align: 'right' });
      } else {
        doc.fillColor(muted).font('Helvetica').fontSize(9).text('No completed sales in this period.', chartLeft + 12, chartTop + 28);
      }

      // Top services table
      const tableY = 525;
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(12).text('Services that moved the business', margin, tableY);
      doc.fillColor(muted).font('Helvetica').fontSize(7.5).text('BEST SELLERS BY UNITS', margin, tableY + 17, { characterSpacing: 0.8 });
      doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text('SERVICE', margin, tableY + 32);
      doc.text('UNITS', W - margin - 150, tableY + 32, { width: 55, align: 'right' });
      doc.text('REVENUE', W - margin - 85, tableY + 32, { width: 85, align: 'right' });
      doc.moveTo(margin, tableY + 44).lineTo(W - margin, tableY + 44).lineWidth(0.7).strokeColor(line).stroke();
      let rowY = tableY + 54;
      const services = data.bestSellers.slice(0, 5);
      services.forEach((item) => {
        doc.fillColor(ink).font('Helvetica').fontSize(9).text(item.name, margin, rowY, { width: contentW - 190, ellipsis: true });
        doc.fillColor(muted).font('Helvetica').fontSize(8.5).text(String(item.quantity), W - margin - 150, rowY, { width: 55, align: 'right' });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(8.5).text(money(item.revenueKobo), W - margin - 85, rowY, { width: 85, align: 'right' });
        rowY += 22;
      });
      if (!services.length) doc.fillColor(muted).font('Helvetica').fontSize(8.5).text('No service sales recorded in this period.', margin, rowY);
      doc.fillColor(muted).font('Helvetica').fontSize(6.8).text('Revenue is recognized from completed sales recorded in Ojaly. NGN amounts exclude no recorded expense unless stated.', margin, 760, { width: contentW });
      doc.moveTo(margin, 778).lineTo(W - margin, 778).lineWidth(0.7).strokeColor(line).stroke();
      doc.fillColor(muted).font('Helvetica').fontSize(6.5).text(`${data.business.name}  ·  ${data.rangeLabel}`, margin, 786);
      doc.text('Powered by Ojaly  ·  ojaly.org', margin, 786, { width: contentW, align: 'right' });
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(6).text('01 / 02', margin, 798, { width: contentW, align: 'right' });

      // PAGE 2 — sales ledger and operating detail
      doc.addPage();
      doc.rect(0, 0, W, 52).fill(ink);
      doc.fillColor(cream).font('Helvetica-Bold').fontSize(13).text('ojaly.', margin, 18);
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(7).text('BUSINESS REPORT', W - margin - 120, 23, { width: 120, align: 'right' });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(22).text('Sales ledger', margin, 78);
      doc.fillColor(muted).font('Helvetica').fontSize(9).text(`Every completed sale in ${data.rangeLabel}.`, margin, 107);
      doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text('DATE', margin, 133);
      doc.text('CUSTOMER', margin + 50, 133);
      doc.text('REFERENCE', W - margin - 160, 133, { width: 100, align: 'right' });
      doc.text('AMOUNT', W - margin - 55, 133, { width: 55, align: 'right' });
      doc.moveTo(margin, 145).lineTo(W - margin, 145).lineWidth(0.7).strokeColor(line).stroke();
      let sy = 155;
      const sales = data.sales.slice().sort((a, b) => new Date(b.soldAt).getTime() - new Date(a.soldAt).getTime()).slice(0, 12);
      sales.forEach((sale) => {
        doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(new Date(sale.soldAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }), margin, sy, { width: 45 });
        doc.fillColor(ink).font('Helvetica').fontSize(8).text(sale.customerName || 'Customer', margin + 50, sy, { width: 230, ellipsis: true });
        doc.fillColor(muted).font('Helvetica').fontSize(7).text(sale.saleNumber || '—', W - margin - 160, sy, { width: 100, align: 'right' });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(8).text(money(sale.totalKobo), W - margin - 55, sy, { width: 55, align: 'right' });
        sy += 18;
      });
      if (!sales.length) doc.fillColor(muted).font('Helvetica').fontSize(9).text('No completed sales recorded.', margin, sy);

      // Expenses
      const exY = Math.max(sy + 26, 390);
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(12).text('Recorded expenses', margin, exY);
      doc.fillColor(muted).font('Helvetica').fontSize(7.5).text('COST OF RUNNING THE BUSINESS', margin, exY + 17, { characterSpacing: 0.8 });
      let ey = exY + 34;
      const expenses = data.expenses.slice(0, 8);
      expenses.forEach((expense) => {
        doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(new Date(expense.date).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }), margin, ey, { width: 45 });
        doc.fillColor(ink).font('Helvetica').fontSize(8).text(expense.notes || expense.category, margin + 50, ey, { width: 300, ellipsis: true });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(8).text(money(expense.amountKobo), W - margin - 60, ey, { width: 60, align: 'right' });
        ey += 18;
      });
      if (!expenses.length) { doc.fillColor(muted).font('Helvetica').fontSize(8.5).text('No expenses recorded in this period.', margin, ey); ey += 18; }

      // What this means
      const insightY = Math.max(ey + 30, 590);
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(12).text('What this means', margin, insightY);
      let iy = insightY + 24;
      const insightLines = [
        summary.salesCount ? `${summary.salesCount} completed sales generated ${money(summary.revenueKobo)}.` : 'No completed sales were recorded in this period.',
        summary.profitKobo >= 0 ? `The business retained ${money(summary.profitKobo)} after expenses.` : `The business is ${money(Math.abs(summary.profitKobo))} below break-even.`,
        data.bestSellers[0] ? `${data.bestSellers[0].name} is the top service by units sold.` : 'No best seller yet.',
      ];
      insightLines.forEach((line) => {
        doc.circle(margin + 3, iy + 3, 2).fill(orange);
        doc.fillColor(ink).font('Helvetica').fontSize(8.5).text(line, margin + 12, iy, { width: contentW - 12 });
        iy += 17;
      });

      doc.moveTo(margin, 790).lineTo(W - margin, 790).lineWidth(0.7).strokeColor(line).stroke();
      doc.fillColor(muted).font('Helvetica').fontSize(6.5).text('Prepared by Ojaly. Confidential business report.', margin, 800);
      doc.text('02 / 02', W - margin - 40, 800, { width: 40, align: 'right' });
      doc.end();
    });
  }

  private async fetchImage(url: string | null | undefined): Promise<Buffer | null> {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) return null;
      const type = response.headers.get('content-type') || '';
      if (!/image\/(png|jpe?g)/i.test(type)) return null;
      const buffer = Buffer.from(await response.arrayBuffer());
      return buffer.length <= 3_000_000 ? buffer : null;
    } catch { return null; }
  }

  async exportCardPdf(businessId: string, query: ReportQueryDto): Promise<Buffer> {
    const data = await this.dashboard(businessId, query);
    const business = await this.businesses.findById(businessId).lean().exec();
    if (!business) throw new BadRequestException('Business not found.');
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const ink = '#06231A'; const orange = '#FF5A1F'; const cream = '#F4F1E8'; const muted = '#5F6B64'; const card = '#FFFFFF';
      const money = (value: number) => formatNaira(value || 0).replace('₦', 'NGN ');
      const W = doc.page.width; const H = doc.page.height;
      doc.rect(0, 0, W, H).fill(cream);
      doc.roundedRect(22, 22, W - 44, H - 44, 16).lineWidth(2).strokeColor(ink).stroke();
      doc.circle(W - 95, 65, 68).fill('#E8D26A');
      doc.fillColor(orange).roundedRect(39, 39, 13, 13, 3).fill();
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(18).text('ojaly', 58, 36);
      doc.fillColor(muted).font('Helvetica').fontSize(7.5).text('OJALY BUSINESS REPORT', 39, 65, { characterSpacing: 1.2 });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(30).text(business.name, 39, 88, { width: 580, ellipsis: true });
      doc.fillColor(muted).font('Helvetica').fontSize(10).text(`${data.range.label}  ·  ${data.range.human}`, 39, 130);
      const summary = data.summary;
      const metrics = [
        ['REVENUE', money(summary.revenueKobo)],
        ['REAL PROFIT', money(summary.profitKobo)],
        ['SALES', String(summary.salesCount)],
        ['MARGIN', `${summary.profitMargin}%`],
      ];
      metrics.forEach(([label, value], i) => {
        const w = (W - 78 - 18) / 4; const x = 39 + i * (w + 6); const y = 170;
        doc.roundedRect(x, y, w, 74, 10).fill(card);
        doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text(label, x + 14, y + 13, { characterSpacing: 0.7 });
        doc.fillColor(i === 1 ? '#0B6B45' : ink).font('Helvetica-Bold').fontSize(20).text(value, x + 14, y + 33, { width: w - 28, ellipsis: true });
      });
      const best = data.bestSellers?.[0];
      doc.roundedRect(39, 267, W - 240, 92, 10).fill(card);
      doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text('BEST SELLER', 53, 282, { characterSpacing: 0.7 });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(14).text(best?.name || 'No sale in this period', 53, 301, { width: W - 290, ellipsis: true });
      if (best) doc.fillColor(muted).font('Helvetica').fontSize(9).text(`${best.quantity} sold  ·  ${money(best.revenueKobo)}`, 53, 324);
      doc.roundedRect(W - 186, 267, 147, 92, 10).fill('#E8D26A');
      doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text('MONEY OWED', W - 172, 282, { characterSpacing: 0.7 });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(18).text(money(data.debts?.outstandingKobo || 0), W - 172, 303, { width: 118 });
      doc.fillColor(muted).font('Helvetica').fontSize(8).text(`${data.debts?.count || 0} customers`, W - 172, 330);
      doc.moveTo(39, 380).lineTo(W - 39, 380).lineWidth(0.7).strokeColor('#D8D0BF').stroke();
      doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text('TOP SERVICES', 39, 397, { characterSpacing: 0.7 });
      const topServices = (data.bestSellers || []).slice(0, 4);
      let rowY = 417;
      topServices.forEach((item: any) => {
        doc.fillColor(ink).font('Helvetica').fontSize(9).text(item.name, 39, rowY, { width: 420, ellipsis: true });
        doc.fillColor(muted).font('Helvetica').fontSize(8).text(`${item.quantity} sold`, 470, rowY, { width: 80, align: 'right' });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(9).text(money(item.revenueKobo), 555, rowY, { width: 120, align: 'right' });
        rowY += 20;
      });
      if (!topServices.length) doc.fillColor(muted).font('Helvetica').fontSize(9).text('No completed sales in this period.', 39, 417);
      doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(`${summary.salesCount} completed sales  ·  Average sale ${summary.salesCount ? money(Math.round(summary.revenueKobo / summary.salesCount)) : 'NGN 0'}  ·  Paid sales recorded in Ojaly, net of recorded expenses.`, 39, 505, { width: W - 78 });
      doc.moveTo(39, 528).lineTo(W - 39, 528).lineWidth(0.7).strokeColor('#D8D0BF').stroke();
      doc.fillColor(muted).font('Helvetica').fontSize(8).text(`${business.name}  ·  ${data.range.label}`, 39, 538);
      doc.text('Powered by Ojaly  ·  ojaly.org', 39, 538, { width: W - 78, align: 'right' });
      doc.end();
    });
  }

  private async periodTotals(businessId: string, from: Date, to: Date): Promise<PeriodTotals> {
    const [sales, expenses] = await Promise.all([
      this.sales.aggregate([
        { $match: { businessId, soldAt: { $gte: from, $lte: to } } },
        {
          $group: {
            _id: null,
            revenueKobo: { $sum: '$totalKobo' },
            cogsKobo: { $sum: '$costKobo' },
            grossProfitKobo: { $sum: '$grossProfitKobo' },
            salesCount: { $sum: 1 },
          },
        },
      ]).exec(),
      this.expenses.aggregate([
        { $match: { businessId, date: { $gte: from, $lte: to } } },
        { $group: { _id: null, total: { $sum: '$amountKobo' } } },
      ]).exec(),
    ]);
    const s = sales[0] || { revenueKobo: 0, cogsKobo: 0, grossProfitKobo: 0, salesCount: 0 };
    const expensesKobo = expenses[0]?.total || 0;
    return {
      revenueKobo: s.revenueKobo,
      cogsKobo: s.cogsKobo,
      expensesKobo,
      grossProfitKobo: s.grossProfitKobo,
      profitKobo: s.grossProfitKobo - expensesKobo,
      salesCount: s.salesCount,
    };
  }

  private async expensesByCategory(businessId: string, from: Date, to: Date) {
    const result = await this.expenses.aggregate([
      { $match: { businessId, date: { $gte: from, $lte: to } } },
      { $group: { _id: '$category', totalKobo: { $sum: '$amountKobo' }, count: { $sum: 1 } } },
      { $sort: { totalKobo: -1 } },
    ]).exec();
    return result.map((r: { _id: string; totalKobo: number; count: number }) => ({ category: r._id, totalKobo: r.totalKobo, count: r.count }));
  }

  private async chart(businessId: string, from: Date, to: Date) {
    const result = await this.sales.aggregate([
      { $match: { businessId, soldAt: { $gte: from, $lte: to } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$soldAt', timezone: 'Africa/Lagos' } },
          revenueKobo: { $sum: '$totalKobo' },
          profitKobo: { $sum: '$grossProfitKobo' },
          sales: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]).exec();
    const expenseChart = await this.expenses.aggregate([
      { $match: { businessId, date: { $gte: from, $lte: to } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$date', timezone: 'Africa/Lagos' } },
          expensesKobo: { $sum: '$amountKobo' },
        },
      },
    ]).exec();
    const map = new Map<string, { date: string; revenueKobo: number; profitKobo: number; expensesKobo: number; sales: number }>();
    for (const r of result) map.set(r._id, { date: r._id, revenueKobo: r.revenueKobo, profitKobo: r.profitKobo, expensesKobo: 0, sales: r.sales });
    for (const e of expenseChart) {
      const entry = map.get(e._id) || { date: e._id, revenueKobo: 0, profitKobo: 0, expensesKobo: 0, sales: 0 };
      entry.expensesKobo = e.expensesKobo;
      entry.profitKobo -= e.expensesKobo;
      map.set(e._id, entry);
    }
    return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  private async bestSellers(businessId: string, from: Date, to: Date) {
    const result = await this.sales.aggregate([
      { $match: { businessId, soldAt: { $gte: from, $lte: to } } },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.productId',
          name: { $first: '$items.name' },
          quantity: { $sum: '$items.quantity' },
          revenueKobo: { $sum: '$items.lineTotalKobo' },
          costKobo: { $sum: '$items.lineCostKobo' },
        },
      },
      { $sort: { quantity: -1, revenueKobo: -1 } },
      { $limit: 5 },
    ]).exec();
    return result.map((r: { _id: string; name: string; quantity: number; revenueKobo: number; costKobo: number }) => ({
      productId: r._id,
      name: r.name,
      quantity: r.quantity,
      revenueKobo: r.revenueKobo,
      profitKobo: r.revenueKobo - r.costKobo,
    }));
  }

  private async slowMovers(businessId: string) {
    const since = new Date(Date.now() - 30 * 86400000);
    const sold = await this.sales.aggregate([
      { $match: { businessId, soldAt: { $gte: since } } },
      { $unwind: '$items' },
      { $group: { _id: '$items.productId', quantity: { $sum: '$items.quantity' } } },
    ]).exec();
    const soldMap = new Map(sold.map((s: { _id: string; quantity: number }) => [s._id, s.quantity]));
    const products = await this.products.find({ businessId, isActive: true }).select('name quantity priceKobo images category').lean().exec();
    return products
      .map((p) => ({
        productId: p._id.toString(),
        name: p.name,
        stock: p.quantity,
        priceKobo: p.priceKobo,
        imageUrl: p.images[0] || null,
        unitsSold: soldMap.get(p._id.toString()) || 0,
      }))
      .sort((a, b) => a.unitsSold - b.unitsSold || b.stock - a.stock)
      .slice(0, 5);
  }

  private async debtTotals(businessId: string) {
    const result = await this.debts.aggregate([
      { $match: { businessId, balanceKobo: { $gt: 0 } } },
      {
        $group: {
          _id: null,
          outstandingKobo: { $sum: '$balanceKobo' },
          count: { $sum: 1 },
          overdueKobo: { $sum: { $cond: [{ $lt: ['$dueDate', new Date()] }, '$balanceKobo', 0] } },
          overdueCount: { $sum: { $cond: [{ $lt: ['$dueDate', new Date()] }, 1, 0] } },
        },
      },
    ]).exec();
    return {
      outstandingKobo: result[0]?.outstandingKobo || 0,
      count: result[0]?.count || 0,
      overdueKobo: result[0]?.overdueKobo || 0,
      overdueCount: result[0]?.overdueCount || 0,
    };
  }

  private async stockTotals(businessId: string) {
    const products = await this.products.find({ businessId, isActive: true }).select('variants').lean().exec();
    let units = 0;
    let costValueKobo = 0;
    let retailValueKobo = 0;
    let lowStock = 0;
    for (const p of products) {
      for (const v of p.variants) {
        units += v.quantity;
        costValueKobo += v.quantity * v.costPriceKobo;
        retailValueKobo += v.quantity * v.priceKobo;
        if (v.quantity <= v.lowStockThreshold) lowStock++;
      }
    }
    return { units, costValueKobo, retailValueKobo, potentialProfitKobo: retailValueKobo - costValueKobo, lowStock, products: products.length };
  }

  private buildInsights(input: {
    totals: PeriodTotals;
    previous: PeriodTotals;
    comparison: { profitPercent: number; revenuePercent: number };
    debts: { outstandingKobo: number; count: number; overdueCount: number };
    stock: { lowStock: number };
    bestSellers: { name: string; quantity: number }[];
    businessName: string;
    rangeLabel: string;
  }): string[] {
    const { totals, previous, comparison, debts, stock, bestSellers, rangeLabel } = input;
    const insights: string[] = [];
    if (totals.salesCount === 0) {
      insights.push(`No sales recorded ${rangeLabel === 'today' ? 'today' : `for ${rangeLabel}`} yet. Record one as soon as money enters your hand — that's how the truth starts.`);
    } else {
      const direction = comparison.profitPercent > 0 ? 'up' : comparison.profitPercent < 0 ? 'down' : 'flat';
      insights.push(
        `You made ${formatNaira(totals.profitKobo)} profit ${rangeLabel}, ${direction === 'flat' ? 'about the same as' : `${direction} ${Math.abs(comparison.profitPercent)}% from`} the previous period.`,
      );
      if (bestSellers[0]) {
        insights.push(`${bestSellers[0].name} is your best seller — ${bestSellers[0].quantity} sold. Keep it in stock.`);
      }
    }
    if (previous.profitKobo === 0 && totals.profitKobo > 0) {
      insights.push('This is your first profitable period on record. Save this report.');
    }
    if (debts.outstandingKobo > 0) {
      insights.push(
        `${formatNaira(debts.outstandingKobo)} is sitting in debts across ${debts.count} customer${debts.count === 1 ? '' : 's'}${debts.overdueCount ? `, and ${debts.overdueCount} is overdue` : ''}. Send a reminder today.`,
      );
    }
    if (stock.lowStock > 0) {
      insights.push(`${stock.lowStock} item${stock.lowStock === 1 ? '' : 's'} ${stock.lowStock === 1 ? 'is' : 'are'} at or below your low-stock line. Restock before it costs you a sale.`);
    }
    if (totals.revenueKobo > 0) {
      const margin = Math.round((totals.profitKobo / totals.revenueKobo) * 100);
      insights.push(`Your profit margin is ${margin}%. ${margin < 20 ? 'Look at your costs — there may be money hiding there.' : 'That is healthy. Keep your prices and costs where they are.'}`);
    }
    return insights;
  }

  private async exportData(businessId: string, query: ReportQueryDto) {
    const preset = (query.range || 'month') as DateRangePreset;
    const range = resolveDateRange(preset, query.from, query.to);
    const business = await this.businesses.findById(businessId).lean().exec();
    if (!business) throw new BadRequestException('Business not found.');
    const [summary, sales, expenses, bestSellers] = await Promise.all([
      this.periodTotals(businessId, range.from, range.to),
      this.sales.find({ businessId, soldAt: { $gte: range.from, $lte: range.to } }).sort({ soldAt: 1 }).lean().exec(),
      this.expenses.find({ businessId, date: { $gte: range.from, $lte: range.to } }).sort({ date: 1 }).lean().exec(),
      this.bestSellers(businessId, range.from, range.to),
    ]);
    return {
      business,
      rangeLabel: humanRangeLabel(range),
      summary,
      sales,
      expenses,
      bestSellers,
      insights: [
        `Revenue: ${formatNaira(summary.revenueKobo)} from ${summary.salesCount} sale${summary.salesCount === 1 ? '' : 's'}.`,
        `Net profit: ${formatNaira(summary.profitKobo)} after ${formatNaira(summary.expensesKobo)} in expenses.`,
        `Cost of goods sold: ${formatNaira(summary.cogsKobo)}.`,
        `Generated by Ojaly on ${new Date().toLocaleDateString('en-NG')}.`,
      ],
    };
  }
}
