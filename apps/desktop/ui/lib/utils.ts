// shadcn 类名合并工具：条件类拼接后归一 Tailwind 冲突
import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

// 供 shadcn 生成的组件与手写变体统一走同一出口
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
