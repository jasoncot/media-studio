import type { PropsWithChildren } from 'react';
import type { Message } from './messages';

// A described failure: the sentence, then the next step, then any extra control (a link or Retry).
export default function Problem({ message, children }: PropsWithChildren<{ message: Message }>): React.JSX.Element {
  return <p role="alert" className="problem"><span>{message.text}</span>{message.action && <span className="problem-action"> · {message.action}</span>}{children && <> {children}</>}</p>;
}
