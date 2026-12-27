import type { OrderStatus, PaymentStatus } from "@crochet-peakz/shared";
import {
  ORDER_STATUS_LABELS,
  PAYMENT_STATUS_LABELS,
} from "@crochet-peakz/shared";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const ORDER_STATUS_CLASSES: Record<OrderStatus, string> = {
  PENDING_PAYMENT: "border-highlight/40 bg-highlight/20 text-foreground",
  CONFIRMED: "border-success bg-success text-success-foreground",
  PROCESSING: "border-border bg-secondary text-secondary-foreground",
  HANDCRAFTING: "border-border bg-secondary text-secondary-foreground",
  READY_TO_SHIP: "border-border bg-secondary text-secondary-foreground",
  SHIPPED: "border-border bg-secondary text-secondary-foreground",
  DELIVERED: "border-success bg-success text-success-foreground",
  CANCELLED: "border-destructive/30 bg-destructive/15 text-destructive",
  REFUNDED: "border-border bg-muted text-foreground",
};

const PAYMENT_STATUS_CLASSES: Record<PaymentStatus, string> = {
  PAID: "border-success bg-success text-success-foreground",
  UNPAID: "border-highlight/40 bg-highlight/20 text-foreground",
  FAILED: "border-destructive/30 bg-destructive/15 text-destructive",
  REFUNDED: "border-border bg-muted text-foreground",
};

/** Props for {@link OrderStatusBadge}. */
export interface OrderStatusBadgeProps {
  status: OrderStatus;
  className?: string;
}

/** Customer readable order status badge. */
export function OrderStatusBadge({ status, className }: OrderStatusBadgeProps) {
  return (
    <Badge
      variant="outline"
      className={cn(ORDER_STATUS_CLASSES[status], className)}
    >
      {ORDER_STATUS_LABELS[status]}
    </Badge>
  );
}

/** Props for {@link PaymentStatusBadge}. */
export interface PaymentStatusBadgeProps {
  status: PaymentStatus;
  className?: string;
}

/** Customer readable payment status badge. */
export function PaymentStatusBadge({
  status,
  className,
}: PaymentStatusBadgeProps) {
  return (
    <Badge
      variant="outline"
      className={cn(PAYMENT_STATUS_CLASSES[status], className)}
    >
      {PAYMENT_STATUS_LABELS[status]}
    </Badge>
  );
}
