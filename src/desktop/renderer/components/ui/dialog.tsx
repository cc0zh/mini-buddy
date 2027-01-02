import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type * as React from "react";
import { cn } from "@/lib/utils.ts";
import { useRegisterBlockingModal } from "@/ui/useOverlayFocus.tsx";

function Dialog({ ...props }: DialogPrimitive.Root.Props) {
	return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({
	className,
	...props
}: Omit<DialogPrimitive.Trigger.Props, "className"> & { className?: string }) {
	return <DialogPrimitive.Trigger data-slot="dialog-trigger" className={cn(className)} {...props} />;
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
	return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ className, ...props }: Omit<DialogPrimitive.Close.Props, "className"> & { className?: string }) {
	return <DialogPrimitive.Close data-slot="dialog-close" className={cn(className)} {...props} />;
}

function DialogOverlay({
	className,
	...props
}: Omit<DialogPrimitive.Backdrop.Props, "className"> & { className?: string }) {
	return (
		<DialogPrimitive.Backdrop
			data-slot="dialog-overlay"
			className={cn(
				"fixed inset-0 z-50 bg-black/35 backdrop-blur-[1px] transition-opacity duration-150 data-starting-style:opacity-0 data-ending-style:opacity-0 dark:bg-black/60",
				className,
			)}
			{...props}
		/>
	);
}

type DialogContentProps = Omit<DialogPrimitive.Popup.Props, "className"> & {
	className?: string;
	showCloseButton?: boolean;
};

function BlockingModalGuard() {
	useRegisterBlockingModal(true);
	return null;
}

function DialogContent({ className, children, showCloseButton = true, ...props }: DialogContentProps) {
	return (
		<DialogPortal>
			<DialogOverlay />
			<DialogPrimitive.Popup
				data-slot="dialog-content"
				className={cn(
					"fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-lg border border-border-strong bg-card p-5 text-card-foreground shadow-lg outline-none transition-all duration-150 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 sm:max-w-lg",
					className,
				)}
				{...props}
			>
				<BlockingModalGuard />
				{children}
				{showCloseButton && (
					<DialogPrimitive.Close
						data-slot="dialog-close"
						aria-label="Close"
						className="absolute top-3.5 right-3.5 inline-flex size-6.5 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/35 focus-visible:outline-none"
					>
						<svg
							aria-hidden="true"
							viewBox="0 0 16 16"
							className="size-3.5"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
						>
							<path d="M4 4l8 8M12 4l-8 8" />
						</svg>
					</DialogPrimitive.Close>
				)}
			</DialogPrimitive.Popup>
		</DialogPortal>
	);
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
	return <div data-slot="dialog-header" className={cn("flex flex-col gap-1.5", className)} {...props} />;
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="dialog-footer"
			className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
			{...props}
		/>
	);
}

function DialogTitle({ className, ...props }: Omit<DialogPrimitive.Title.Props, "className"> & { className?: string }) {
	return (
		<DialogPrimitive.Title
			data-slot="dialog-title"
			className={cn("text-sm font-semibold leading-none text-foreground", className)}
			{...props}
		/>
	);
}

function DialogDescription({
	className,
	...props
}: Omit<DialogPrimitive.Description.Props, "className"> & { className?: string }) {
	return (
		<DialogPrimitive.Description
			data-slot="dialog-description"
			className={cn("text-xs leading-relaxed text-muted-foreground", className)}
			{...props}
		/>
	);
}

export {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogOverlay,
	DialogPortal,
	DialogTitle,
	DialogTrigger,
};
