// The log of one process: a line per event ('<time> <service> <level> <message>' on stderr) and, through evlog, one wide
// event per request, job or step. An entry provides it once, named after its service.
import { initWideEvents, logger, type Logger } from '@agentlab/platform/log';
import { Context, Layer } from 'effect';

export class Log extends Context.Service<Log, Logger>()('agentlab/Log') {
  static make(service: string, write?: (line: string) => void): Logger {
    return logger(service, write);
  }

  // `quietInTerminal`: a command a person runs at the terminal prints only its own output, not the wide events
  static layer(service: string, options: { quietInTerminal?: boolean } = {}): Layer.Layer<Log> {
    return Layer.sync(Log, () => {
      initWideEvents(service, options);
      return Log.make(service);
    });
  }
}
