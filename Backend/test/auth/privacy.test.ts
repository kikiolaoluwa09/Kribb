import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { authModule } from '../../src/modules/auth/index.js';
import { createLogger } from '../../src/platform/logger/index.js';
import { until, useHarness } from '../helpers/harness.js';
import { newPhone, people } from '../helpers/people.js';

const lines: string[] = [];
const h = useHarness({ http: true, workers: true, modules: [authModule], realSessions: true, logger: createLogger('debug', { write: (line: string) => { lines.push(line); } }) });
const p = people(h);

describe('personal data', () => {
  it('[R20] a whole journey leaves no ID number, birth date, code, token or readable phone number in any table or log line', async () => {
    const x = await p.person('agent', { email: 'journey@example.com' });
    const secrets = [x.token, x.refresh, x.phone];
    // An identity check, whose callback is full of personal data.
    const started = await p.post('/v1/verifications/identity', { id_type: 'nin' }, x.token);
    const ref = (started.body.provider_session_token as string).replace('session_', '');
    await p.webhook('/webhooks/identity', h.identity.result(ref, 'approved', 'Chidi Okafor Legalname'));
    const identity = async () => ((await p.get('/v1/verifications', x.token)).body.data as { kind: string; status: string }[]).find((c) => c.kind === 'identity')?.status;
    await until(async () => (await identity()) === 'approved');
    // A forged callback, a refused text, a wrong code and a number change.
    await p.webhook('/webhooks/identity', { raw: Buffer.from('{"nin":"12345678901"}'), headers: new Headers() });
    h.clock.advance(60_000);
    h.sms.failing = 'refuse';
    await p.post('/v1/auth/otp', { phone: x.phone, device_id: x.device });
    h.sms.failing = null;
    const code = await p.askCode(x.phone);
    await p.post('/v1/auth/otp/verify', { challenge_id: code.challenge_id, code: p.wrong(code.code), device: { id: x.device, platform: 'web' } });
    const phone = newPhone();
    const change = await p.post('/v1/auth/number-change', { phone }, x.token, { headers: await p.stepUp(x) });
    await p.post('/v1/auth/number-change', { challenge_id: change.body.challenge_id, code: p.lastCode(phone) }, x.token);
    await p.webhook('/webhooks/identity', h.identity.result(h.identity.selfieMatches.at(-1)!.ref, 'approved', null));
    await until(async () => (await h.ctx.ports.identity.findByPhone(phone))?.id === x.id);
    await until(() => h.sms.sent.some((m) => m.to === x.phone && m.body.includes('different phone number')));

    secrets.push(phone, '12345678901', 'A01234567', '1990-04-03', 'aGVsbG8=', 'Legalname');
    secrets.push(...secrets.filter((s) => s.startsWith('+234')).flatMap((s) => [s.slice(1), s.slice(4), `0${s.slice(4)}`]));
    const { rows: tables } = await h.ctx.db.primary.execute<{ name: string }>(sql`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ('core','money','ops')`);
    expect(tables.length).toBeGreaterThan(40);
    for (const { name } of tables) {
      const text = JSON.stringify((await h.ctx.db.primary.execute(sql.raw(`SELECT t::text FROM ${name} t`))).rows);
      for (const secret of secrets) expect(text.includes(secret), `${secret.slice(0, 12)} in ${name}`).toBe(false);
    }
    expect(lines.length).toBeGreaterThan(5);
    const log = lines.join('');
    for (const secret of [...secrets, 'journey@example.com']) expect(log.includes(secret), `${secret.slice(0, 12)} in the logs`).toBe(false);
  });
});
