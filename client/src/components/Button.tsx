import { forwardRef, type ButtonHTMLAttributes } from "react";
import { Button as MaiaButton } from "./ui/button";
import { Spinner } from "./ui/spinner";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "danger" | "danger-solid" | "brand";
  size?: "compact" | "medium" | "large";
  loading?: boolean;
}

/** Native button semantics, including refs and submit behavior, with shared UI tokens. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  variant = "secondary", size = "medium", loading = false,
  type = "button", disabled, className = "", children, ...props
}, ref) {
  const appearance = {
    primary: "default", brand: "default", secondary: "secondary",
    ghost: "ghost", danger: "destructive", "danger-solid": "destructive",
  } as const;
  const icon = className.includes("echo-button--icon-only");
  const scale = icon
    ? { compact: "icon-sm", medium: "icon", large: "icon-lg" } as const
    : { compact: "sm", medium: "default", large: "lg" } as const;
  return <MaiaButton variant={appearance[variant]} size={scale[size]} {...props} ref={ref} type={type} disabled={disabled || loading}
    aria-busy={loading || props["aria-busy"]}
    className={`echo-button echo-button--${variant} echo-button--${size} ${className}`}>
    <span className={`echo-button__content${loading ? " echo-button__content--loading" : ""}`}>{children}</span>
    {loading && <Spinner className="echo-button__spinner" aria-hidden="true" />}
  </MaiaButton>;
});

export const IconButton = forwardRef<HTMLButtonElement, ButtonProps & { label: string }>(function IconButton({
  label, variant = "ghost", size = "compact", className = "", ...props
}, ref) {
  return <Button {...props} ref={ref} variant={variant} size={size} aria-label={label}
    className={`echo-button--icon-only ${className}`} />;
});

/** An action inside a composite control. The host owns the hit area and icon scale. */
export const InlineButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>(
  function InlineButton(props, ref) {
    return <MaiaButton ref={ref} variant="ghost" size="inline" {...props} />;
  },
);
