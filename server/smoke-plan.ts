import { z } from 'zod';

const selector = z.string().trim().min(1).max(500);
const keys = ['Enter', 'Escape', 'Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Space'] as const;
const step = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['visible', 'hidden', 'enabled', 'click']), selector }),
  z.object({ action: z.literal('press'), selector, key: z.enum(keys) }),
  z.object({ action: z.literal('fill'), selector, text: z.string().max(4000) }),
  z.object({ action: z.literal('text'), selector, contains: z.string().min(1).max(4000) }),
  z.object({ action: z.literal('value'), selector, equals: z.string().max(4000) }),
  z.object({ action: z.literal('attribute'), selector, name: z.string().min(1).max(100), equals: z.string().max(4000) }),
]);
export const smokePlan = z.object({
  url: z.url().refine(value => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !url.username && !url.password;
  }, 'Enter an HTTP or HTTPS URL on localhost.'),
  steps: z.array(step).min(1).max(30),
});
export type SmokePlan = z.infer<typeof smokePlan>;
export type SmokeStep = z.infer<typeof step>;
