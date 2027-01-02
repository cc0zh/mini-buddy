import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import type * as React from "react";
import { cn } from "@/lib/utils.ts";
import { useRegisterBlockingModal } from "../../ui/useOverlayFocus.tsx";

function PopoverBlockingGuard() {
	useRegisterBlockingModal(true);
	return null;
}

function Popover({ ...props }: PopoverPrimitive.Root.Props) {
	return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger({
	className,
	...props
}: Omit<PopoverPrimitive.Trigger.Props, "className"> & { className?: string }) {
	return <PopoverPrimitive.Trigger data-slot="popover-trigger" className={cn(className)} {...props} />;
}

function PopoverPortal({ ...props }: PopoverPrimitive.Portal.Props) {
	return <PopoverPrimitive.Portal data-slot="popover-portal" {...props} />;
}

function PopoverClose({
	className,
	...props
}: Omit<PopoverPrimitive.Close.Props, "className"> & { className?: string }) {
	return <PopoverPrimitive.Close data-slot="popover-close" className={cn(className)} {...props} />;
}

type PopoverContentProps = Omit<PopoverPrimitive.Popup.Props, "className"> &
	Pick<PopoverPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset"> & {
		className?: string;
	};

function PopoverContent({
	className,
	align = "center",
	alignOffset = 0,
	side = "bottom",
	sideOffset = 6,
	children,
	...props
}: PopoverContentProps) {
	return (
		<PopoverPortal>
			<PopoverPrimitive.Positioner
				data-slot="popover-positioner"
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				className="z-50 outline-none"
			>
				<PopoverPrimitive.Popup
					data-slot="popover-content"
					className={cn(
						"z-50 w-72 origin-(--transform-origin) rounded-md border border-border-strong bg-popover p-3 text-popover-foreground shadow-md outline-none transition-all duration-120 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0",
						className,
					)}
					{...props}
				>
					<PopoverBlockingGuard />
					{children}
				</PopoverPrimitive.Popup>
			</PopoverPrimitive.Positioner>
		</PopoverPortal>
	);
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
	return <div data-slot="popover-header" className={cn("flex flex-col gap-1", className)} {...props} />;
}

function PopoverTitle({
	className,
	...props
}: Omit<PopoverPrimitive.Title.Props, "className"> & { className?: string }) {
	return (
		<PopoverPrimitive.Title
			data-slot="popover-title"
			className={cn("text-xs font-semibold text-foreground", className)}
			{...props}
		/>
	);
}

function PopoverDescription({
	className,
	...props
}: Omit<PopoverPrimitive.Description.Props, "className"> & { className?: string }) {
	return (
		<PopoverPrimitive.Description
			data-slot="popover-description"
			className={cn("text-xs text-muted-foreground", className)}
			{...props}
		/>
	);
}

export {
	Popover,
	PopoverClose,
	PopoverContent,
	PopoverDescription,
	PopoverHeader,
	PopoverPortal,
	PopoverTitle,
	PopoverTrigger,
};
