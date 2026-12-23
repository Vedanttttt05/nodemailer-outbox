import { killAtEveryStep } from './support/crash-suite.ts';

await killAtEveryStep('telling the owner about an email that is not in Sent');
