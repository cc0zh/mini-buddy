import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils.ts";

const badgeVariants = cva(
	"inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-sm border border-transparent px-1.5 text-[11px] font-medium tabular-nums transition-colors select-none [&_svg]:pointer-events-none [&_svg]:size-3",
	{
		variants: {
			variant: {
				default: "bg-primary text-primary-foreground",
				secondary: "border-border bg-secondary text-muted-foreground",
				outline: "border-border-strong bg-transparent text-foreground",
				accent: "bg-control-soft text-[var(--control-badge-fg)]",
				success: "bg-success-soft text-success",
				warning: "bg-warning-soft text-warning",
				destructive: "bg-danger-soft text-[var(--danger-badge-fg)]",
				ghost: "bg-transparent text-muted-foreground",
			},
		},
		defaultVariants: {
			variant: "default",
		},
	},
);

export type BadgeProps = React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>;

function Badge({ className, variant = "default", ...props }: BadgeProps) {
	return <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
