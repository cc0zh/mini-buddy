import type * as React from "react";
import { cn } from "@/lib/utils.ts";

export type InputProps = React.ComponentProps<"input">;

function Input({ className, type, ...props }: InputProps) {
	return (
		<input
			data-slot="input"
			type={type}
			className={cn(
				"flex h-8 w-full min-w-0 rounded-sm border border-input bg-card px-2.5 py-1.5 text-[13px] text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/25",
				className,
			)}
			{...props}
		/>
	);
}

export { Input };
