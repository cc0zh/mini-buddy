import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils.ts";

const buttonVariants = cva(
	"inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm border border-transparent text-[13px] font-medium outline-none transition-colors select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
	{
		variants: {
			variant: {
				default: "bg-primary text-primary-foreground hover:bg-primary/90",
				accent: "bg-control-solid text-control-solid-foreground hover:bg-control-solid-hover",
				outline: "border-border-strong bg-card text-foreground hover:bg-accent hover:text-accent-foreground",
				secondary: "bg-secondary text-secondary-foreground hover:bg-accent",
				ghost: "bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground",
				destructive: "bg-destructive-solid text-destructive-solid-foreground hover:bg-destructive-solid-hover",
				"destructive-outline": "border-destructive/35 bg-transparent text-destructive hover:bg-danger-soft",
				link: "text-control underline-offset-4 hover:underline",
			},
			size: {
				default: "h-7.5 px-3",
				xs: "h-6 gap-1 rounded-sm px-2 text-xs",
				sm: "h-6.5 gap-1 px-2.5 text-xs",
				lg: "h-9 px-4 text-sm",
				icon: "size-7",
				"icon-xs": "size-5 rounded-sm",
				"icon-sm": "size-6.5",
				"icon-lg": "size-8",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

export type ButtonProps = React.ComponentProps<"button"> & VariantProps<typeof buttonVariants>;

function Button({ className, variant = "default", size = "default", type = "button", ...props }: ButtonProps) {
	return (
		<button data-slot="button" type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />
	);
}

export { Button, buttonVariants };
