import type { AppContext } from '../../context.js';
import { createAccounts } from './accounts.js';
import { createChecks } from './checks.js';
import { createKeyed } from './keyed.js';
import { createNumberChange } from './number-change.js';
import { createProfiles } from './profiles.js';
import { createLimits } from './limits.js';
import { createOtp } from './otp.js';
import { createSessions } from './sessions.js';
import { createStaff } from './staff.js';
import { createTokens } from './tokens.js';

export const createServices = (ctx: AppContext) => {
  const limits = createLimits(ctx);
  const tokens = createTokens(ctx.env, ctx.clock);
  const sessions = createSessions(ctx, tokens);
  const otp = createOtp(ctx, limits);
  const accounts = createAccounts(ctx, sessions);
  return {
    ctx, limits, tokens, sessions, otp, accounts, keyed: createKeyed(ctx), profiles: createProfiles(ctx, accounts), checks: createChecks(ctx), staff: createStaff(ctx, { tokens, limits }),
    numberChange: createNumberChange(ctx, { otp, accounts, sessions }),
  };
};
export type Services = ReturnType<typeof createServices>;
