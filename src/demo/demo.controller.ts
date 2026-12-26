import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { BUSINESSES } from './scenarios';
import { buildTimeline } from './timeline';

/**
 * Public demo API. It never dials, never calls an AI service and stores
 * nothing: a call id holds the business, goal and start time, and the call
 * is replayed from those.
 */
@Controller('demo')
export class DemoController {
  @Get('businesses')
  businesses() {
    return BUSINESSES.map(({ menu: _menu, ...business }) => business);
  }

  @Post('calls')
  start(@Body() body: { businessId?: string; goal?: string }) {
    const business = BUSINESSES.find((b) => b.id === body?.businessId);
    if (!business) throw new BadRequestException('Unknown businessId');
    if (!body.goal || !business.goals.includes(body.goal)) {
      throw new BadRequestException(`goal must be one of: ${business.goals.join(', ')}`);
    }
    const id = Buffer.from(
      JSON.stringify([business.id, body.goal, Date.now()]),
    ).toString('base64url');
    return { callId: id };
  }

  @Get('calls/:id')
  call(@Param('id') id: string) {
    const { business, goal, startedAt } = decode(id);
    const timeline = buildTimeline(business, goal);
    const elapsedMs = Date.now() - startedAt;
    const events = timeline.filter((e) => e.atMs <= elapsedMs);
    return {
      callId: id,
      business: { id: business.id, name: business.name, phone: business.phone },
      goal,
      startedAt: new Date(startedAt).toISOString(),
      done: events.length === timeline.length,
      events,
    };
  }
}

function decode(id: string) {
  try {
    const [businessId, goal, startedAt] = JSON.parse(
      Buffer.from(id, 'base64url').toString(),
    ) as [string, string, number];
    const business = BUSINESSES.find((b) => b.id === businessId);
    if (business && business.goals.includes(goal) && Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= Date.now()) {
      return { business, goal, startedAt };
    }
  } catch {
    // fall through to the 404
  }
  throw new NotFoundException('Call not found');
}
