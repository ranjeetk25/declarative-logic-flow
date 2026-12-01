import * as React from "react";
import { cn } from "./cn";

export type LabelProps = React.LabelHTMLAttributes<HTMLLabelElement>;

/** Form field label primitive aligned with Tailwind semantic text tokens. */
export const Label = React.forwardRef<HTMLLabelElement, LabelProps>(
  ({ className, ...props }, ref) => (
    // biome-ignore lint/a11y/noLabelWithoutControl: consumers pass htmlFor or wrap controls inside Label
    <label
      ref={ref}
      className={cn(
        "text-xs font-medium leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-70",
        className,
      )}
      {...props}
    />
  ),
);
Label.displayName = "Label";
