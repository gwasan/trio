type ActionSender = (name: string, context: Record<string, string>) => void;

let sender: ActionSender = () => undefined;

export function bindAction(next: ActionSender): void {
  sender = next;
}

export function sendAction(name: string, context: Record<string, string>): void {
  sender(name, context);
}
