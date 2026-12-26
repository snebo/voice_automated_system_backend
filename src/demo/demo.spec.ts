import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AppModule } from '../app.module';
import { BUSINESSES } from './scenarios';
import { buildTimeline } from './timeline';

describe('demo timeline', () => {
  const cases = BUSINESSES.flatMap((b) => b.goals.map((g) => [b.id, g, b] as const));

  it.each(cases)('%s reaches the right person for %s', (_id, goal, business) => {
    const events = buildTimeline(business, goal);
    const last = events[events.length - 1];
    const contact = events.find((e) => e.type === 'contact');

    expect(last).toMatchObject({ type: 'status', status: 'COMPLETED' });
    const department = contact?.type === 'contact' ? contact.contact.department : '';
    expect(department).toContain(goal);
    expect(events.every((e, i) => i === 0 || e.atMs >= events[i - 1].atMs)).toBe(true);
  });
});

describe('demo API', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule.register('demo')],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());
  afterEach(() => jest.restoreAllMocks());

  it('replays a call as time passes', async () => {
    const http = app.getHttpServer();
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const { body } = await request(http)
      .post('/demo/calls')
      .send({ businessId: 'brightpath-software', goal: 'support' })
      .expect(201);

    const early = await request(http).get(`/demo/calls/${body.callId}`).expect(200);
    expect(early.body.done).toBe(false);
    expect(early.body.events).toHaveLength(1);

    clock.mockReturnValue(now + 10 * 60_000);
    const late = await request(http).get(`/demo/calls/${body.callId}`).expect(200);
    expect(late.body.done).toBe(true);
    const keys = late.body.events.filter((e: { type: string }) => e.type === 'keypress');
    expect(keys.map((e: { digit: string }) => e.digit)).toEqual(['2', '2']);
  });

  it('rejects unknown businesses, goals and ids', async () => {
    const http = app.getHttpServer();
    await request(http).post('/demo/calls').send({ businessId: 'nope', goal: 'billing' }).expect(400);
    await request(http).post('/demo/calls').send({ businessId: 'lakeside-clinic', goal: 'sales' }).expect(400);
    await request(http).get('/demo/calls/garbage').expect(404);
  });

  it('has no route that can place a real call', async () => {
    await request(app.getHttpServer()).post('/calls/start').send({ to: '+15551234567' }).expect(404);
  });
});
