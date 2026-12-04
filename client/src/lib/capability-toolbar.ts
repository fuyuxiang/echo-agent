import { createContext } from "react";

/** The management shell supplies a shared toolbar slot for directory controls. */
export const CapabilityToolbarContext = createContext<HTMLElement | null>(null);
