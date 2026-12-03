import { createContext, useContext } from 'react';

interface AgentContextValue {
  enabled: boolean;
  // Sends a message to the Claude chat panel (opening it if needed).
  askClaude: (text: string) => void;
}

export const AgentContext = createContext<AgentContextValue>({
  enabled: false,
  askClaude: () => {},
});

export function useAgent(): AgentContextValue {
  return useContext(AgentContext);
}
