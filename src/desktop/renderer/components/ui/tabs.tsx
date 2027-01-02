import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils.ts";

export type TabsProps = Omit<TabsPrimitive.Root.Props, "className"> & {
	className?: string;
};

function Tabs({ className, orientation = "horizontal", ...props }: TabsProps) {
	return (
		<TabsPrimitive.Root
			data-slot="tabs"
			data-orientation={orientation}
			orientation={orientation}
			className={cn("group/tabs flex gap-2 data-[orientation=horizontal]:flex-col", className)}
			{...props}
		/>
	);
}

const tabsListVariants = cva(
	"group/tabs-list inline-flex w-fit items-center justify-center rounded-md border border-border bg-secondary p-0.5 text-muted-foreground",
	{
		variants: {
			variant: {
				default: "bg-secondary",
				line: "gap-1 rounded-none border-0 border-b border-border bg-transparent p-0",
			},
		},
		defaultVariants: {
			variant: "default",
		},
	},
);

export type TabsListProps = Omit<TabsPrimitive.List.Props, "className"> &
	VariantProps<typeof tabsListVariants> & {
		className?: string;
	};

function TabsList({ className, variant = "default", ...props }: TabsListProps) {
	return (
		<TabsPrimitive.List
			data-slot="tabs-list"
			data-variant={variant}
			className={cn(tabsListVariants({ variant }), className)}
			{...props}
		/>
	);
}

export type TabsTriggerProps = Omit<TabsPrimitive.Tab.Props, "className"> & {
	className?: string;
};

function TabsTrigger({ className, ...props }: TabsTriggerProps) {
	return (
		<TabsPrimitive.Tab
			data-slot="tabs-trigger"
			className={cn(
				"relative inline-flex h-6 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm px-2.5 text-xs font-medium text-muted-foreground transition-colors outline-none select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-50 data-active:bg-card data-active:text-foreground data-active:shadow-xs group-data-[variant=line]/tabs-list:rounded-none group-data-[variant=line]/tabs-list:border-b-2 group-data-[variant=line]/tabs-list:border-transparent group-data-[variant=line]/tabs-list:data-active:border-control group-data-[variant=line]/tabs-list:data-active:bg-transparent group-data-[variant=line]/tabs-list:data-active:shadow-none",
				className,
			)}
			{...props}
		/>
	);
}

export type TabsContentProps = Omit<TabsPrimitive.Panel.Props, "className"> & {
	className?: string;
};

function TabsContent({ className, ...props }: TabsContentProps) {
	return <TabsPrimitive.Panel data-slot="tabs-content" className={cn("flex-1 outline-none", className)} {...props} />;
}

export { Tabs, TabsContent, TabsList, TabsTrigger, tabsListVariants };
