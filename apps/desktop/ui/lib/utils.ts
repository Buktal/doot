// shadcn class-name merge utility: joins conditional classes then normalizes Tailwind conflicts.
import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

// The single exit shared by shadcn-generated components and hand-written variants.
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
