import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../../database/prisma.service';
import { ANALYTICS_QUEUE, RECORD_CLICK_JOB, ClickEventPayload } from './analytics.constants';


@Injectable()
export class AnalyticsService {

    private enqueueFailureCount = 0;
    private readonly logger = new Logger(AnalyticsService.name);
    constructor(
        @InjectQueue(ANALYTICS_QUEUE) private readonly analyticsQueue: Queue,
        private readonly prismaService : PrismaService,
    ){}

    onModuleInit() {
        this.logger.log(`Queue '${ANALYTICS_QUEUE}' initialized`);
    }

    // clickevent pus
    async trackClick(payload: ClickEventPayload): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const addJob = this.analyticsQueue.add(RECORD_CLICK_JOB, payload, {
                removeOnComplete: 1000,
                removeOnFail: 5000,
                attempts: 3,
                backoff: {
                    type: 'exponential',
                    delay: 1000,
                },
            });

            // Prevent unhandled rejection if addJob rejects after timeout wins the race
            addJob.catch(() => {});

            const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('Analytics queue enqueue timed out')),
                    1000,
                );
            });

            await Promise.race([addJob, timeout]);
        } catch (err) {
            this.enqueueFailureCount++;
            this.logger.error(
                `Failed to enqueue click for link ${payload.linkId} (total enqueue failures: ${this.enqueueFailureCount})`,
                err instanceof Error ? err.stack : String(err),
            );
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async getQueueHealth() {
        try {
            const counts = await this.analyticsQueue.getJobCounts(
                'waiting',
                'active',
                'failed',
            );
            return {
                status: 'up',
                waiting: counts.waiting ?? 0,
                active: counts.active ?? 0,
                failed: counts.failed ?? 0,
                enqueueFailures: this.enqueueFailureCount,
            };
        } catch (err) {
            return {
                status: 'down',
                error: err instanceof Error ? err.message : 'Queue unavailable',
                enqueueFailures: this.enqueueFailureCount,
            };
        }
    }

    async getLinkAnalytics(linkId: string, userId: string) {
        const link = await this.prismaService.link.findFirst({
            where: {id: linkId,
                userId: userId,
            },
            select: {
                id: true,
                shortCode: true,
                originalUrl: true,
                title: true,
                clicksCount: true,
                createdAt: true,
            }
        });

        if(!link){
            throw new NotFoundException('Link not found');
        }

        const [topCountries, topBrowsers, topDevices, topReferrers, uniqueVisitors] = await Promise.all([
            this.prismaService.click.groupBy({
                by: ['country'],
                where: {linkId},
                _count: {id: true},
                orderBy: {_count: {id: 'desc'}},
                take: 5,
            }),

            this.prismaService.click.groupBy({
                by: ['browser'],
                where: {linkId},
                _count: {id: true},
                orderBy: {_count: {id: 'desc'}},
                take: 5
,            }),

            this.prismaService.click.groupBy({
                by: ['device'],
                where: {linkId},
                _count: {id: true},
                orderBy: {_count: {id: 'desc'}},
                take: 5,
            }),

            this.prismaService.click.groupBy({
                by: ['referrer'],
                where: {linkId},
                _count: {id: true},
                orderBy: {_count: {id: 'desc'}},
                take: 5,

            }),

            this.prismaService.$queryRaw<[{ count: number }]>`
                SELECT COUNT(DISTINCT ip_hash)::int as count FROM clicks WHERE link_id = ${linkId}
            `,
        ]);

        return {
            link,
            summary: {
                totalClicks: link.clicksCount,
                uniqueVisitors: uniqueVisitors[0]?.count ?? 0,
            },
            topCountries: topCountries.map((c) => ({
                country: c.country, clicks: c._count.id
            })),
            topBrowsers: topBrowsers.map((b) => ({
                browser: b.browser, clicks: b._count.id,
            })),
            topDevices: topDevices.map((d) => ({
                device: d.device, clicks: d._count.id,
            })),
            topReferrers: topReferrers.map((r) => ({
                referrer: r.referrer, clicks: r._count.id
            })),
        };
    }

    // getting hourly/daily clicks counts for graph charting


    async getTimeSeriesAnalytics(linkId: string, userId: string,  days = 7){

        //verifying ownership

        const link = await this.prismaService.link.findFirst({
            where: {
                id: linkId,
                userId: userId,
            },
            select: {id: true},
        });

        if (!link) {
            throw new NotFoundException('Link not found');
        }

        // Bounding days between 1 and 90 to prevent query abuse and infinite loops
        const boundedDays = Math.min(Math.max(Math.floor(days) || 7, 1), 90);

        // fetching clicks
        const sinceDate = new Date();
        sinceDate.setDate(sinceDate.getDate() - boundedDays);

        const clicks = await this.prismaService.click.findMany({
            where: {
                linkId,
                timestamp: {gte: sinceDate},
            },

            select: {timestamp: true},
            orderBy: {timestamp: 'asc'},
        });


        const dailyMap: Record<string, number> = {};
        for (let i = 0; i < boundedDays; i++){
            const d = new Date();
            d.setDate(d.getDate() - i);
            const key = d.toISOString().split('T')[0];
            dailyMap[key] = 0;
        }

        clicks.forEach((c) => {
            const day = c.timestamp.toISOString().split('T')[0];
            if(dailyMap[day] !== undefined) {
                dailyMap[day]++;
            }
        });

        return Object.entries(dailyMap)
            .map(([date, clicks]) => ({date, clicks}))
            .sort((a,b) => a.date.localeCompare(b.date));



    }



}