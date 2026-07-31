import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { ACTOR_HUMAN } from '../events/types.js';
import {
  parseEmergencyTarget,
  type EmergencyService,
} from '../emergency/service.js';
import { parseOrThrow } from './schemas.js';

const emergencyStopSchema = z
  .strictObject({
    target: z.string().min(1).max(512).optional(),
    all: z.literal(true).optional(),
    reason: z.string().min(1).max(4_000).nullish(),
    actor: z.string().min(1).max(200).optional(),
  })
  .superRefine((input, context) => {
    const hasTarget = input.target !== undefined;
    const hasAll = input.all === true;
    if (hasTarget === hasAll) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'target 与 all:true 必须且只能给一个',
      });
    }
  });

export interface EmergencyRoutesOptions {
  emergencyService: EmergencyService;
  wrap: (handler: (req: Request, res: Response) => Promise<void> | void) => any;
}

export function registerEmergencyRoutes(app: Express, options: EmergencyRoutesOptions): void {
  app.post(
    '/api/emergency-stop',
    options.wrap(async (req: Request, res: Response) => {
      const input = parseOrThrow(emergencyStopSchema, req.body ?? {}, '急停');
      const target =
        input.all === true ? ({ type: 'all' } as const) : parseEmergencyTarget(input.target!);
      const result = await options.emergencyService.stop({
        target,
        actor: input.actor ?? ACTOR_HUMAN,
        reason: input.reason ?? null,
      });
      res.json(result);
    }),
  );
}
