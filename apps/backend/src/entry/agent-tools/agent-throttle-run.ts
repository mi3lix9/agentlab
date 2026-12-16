import { Effect } from 'effect';
import { exitAs, ThrottleRunService } from '@/features/throttle/index.ts';

const argv = process.argv.slice(2);
const throttle = Effect.flatMap(Effect.service(ThrottleRunService), (t) => t.run(argv));
exitAs(await Effect.runPromise(throttle.pipe(Effect.provide(ThrottleRunService.layer()))));
