import type {
  CurrencyCode,
  OrderCancelReason,
  OrderStatus,
  PaymentGateway,
  PaymentRefundStatus,
  PaymentStatus,
} from "../types/index.js";
import type { OrderAddress } from "../checkout/types.js";

/** Customer safe receipt line item shared by order detail and checkout status DTOs. */
export interface OrderLineItemDto {
  productTitle: string;
  variantDescription: string | null;
  quantity: number;
  unitPrice: string;
  totalPrice: string;
  isDigital: boolean;
  imageUrl: string | null;
  productSlug: string | null;
}

/** Customer safe last payment failure summary. */
export interface OrderPaymentFailureDto {
  code: string | null;
  message: string;
}

/** Recorded order status transition shown in the tracking timeline. */
export interface OrderStatusEventDto {
  status: OrderStatus;
  note: string | null;
  createdAt: string;
}

/** Recent personal order summary shown on the track order page. */
export interface OrderSummaryDto {
  orderNumber: string;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  currency: CurrencyCode;
  total: number;
  itemCount: number;
  createdAt: string;
  estimatedDeliveryMin: string | null;
  estimatedDeliveryMax: string | null;
}

/** Full customer safe order detail shown on checkout complete and order tracking pages. */
export interface OrderDetailDto {
  orderNumber: string;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentGateway: PaymentGateway;
  currency: CurrencyCode;
  subtotal: number;
  shipping: number;
  discount: number;
  total: number;
  digitalOnly: boolean;
  isOwner: boolean;
  shippingAddress: OrderAddress | null;
  notes: string | null;
  createdAt: string;
  paidAt: string | null;
  cancelledAt: string | null;
  cancelReason: OrderCancelReason | null;
  lastPaymentFailure: OrderPaymentFailureDto | null;
  refundStatus: PaymentRefundStatus | null;
  estimatedDeliveryMin: string | null;
  estimatedDeliveryMax: string | null;
  courierName: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  items: OrderLineItemDto[];
  statusEvents: OrderStatusEventDto[];
}

/** Response envelope for `GET /api/orders`. */
export interface OrderListResponse {
  orders: OrderSummaryDto[];
}

/** Response envelope for `GET /api/orders/:orderNumber`. */
export interface OrderDetailResponse {
  data: OrderDetailDto;
}

/** Normalized order number input after trimming and uppercasing. */
export interface NormalizedOrderNumberInput {
  orderNumber: string;
}
