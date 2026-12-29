import type {
  CurrencyCode,
  OrderCancelReason,
  OrderStatus,
  PaymentGateway,
  PaymentRefundStatus,
  PaymentStatus,
} from "../types/index.js";
import type { CartAdjustmentDto, CartLineDto } from "../cart/types.js";
import type { OrderLineItemDto } from "../orders/types.js";

/** Runtime payment capability mode reported by the API and resolved by the web app. */
export type PaymentMode = "stripe" | "fake" | "disabled";

/** Checkout readiness blockers returned in `CheckoutQuoteDto.blockers`. */
export type CheckoutBlocker =
  | "CART_EMPTY"
  | "CART_HAS_UNAVAILABLE_ITEMS"
  | "EMAIL_UNVERIFIED"
  | "PAYMENTS_DISABLED"
  | "SHIPPING_UNAVAILABLE";

/** Validated shipping address input submitted from the checkout form. */
export interface OrderAddressInput {
  fullName: string;
  phone: string;
  streetAddress: string;
  city: string;
  stateDivision: string | null;
  postalCode: string | null;
  countryCode: string;
}

/** Server owned address snapshot persisted on an order. */
export interface OrderAddress extends OrderAddressInput {
  countryName: string;
}

/** One cart line inside a checkout quote, enriched with its line total in the active currency. */
export interface CheckoutLineDto extends CartLineDto {
  lineTotal: number;
}

/** Quoted shipping zone and flat rate amount in the active currency. */
export interface CheckoutShippingQuoteDto {
  zoneName: string;
  amount: number;
}

/** Customer and runtime context loaded on `/checkout`. */
export interface CheckoutContextDto {
  email: string;
  emailVerified: boolean;
  paymentMode: PaymentMode;
  prefillAddress: Partial<OrderAddressInput>;
}

/** Server calculated checkout quote in the active currency and country. */
export interface CheckoutQuoteDto {
  currency: CurrencyCode;
  countryCode: string;
  lines: CheckoutLineDto[];
  subtotal: number;
  shipping: CheckoutShippingQuoteDto | null;
  total: number | null;
  blockers: CheckoutBlocker[];
  adjustments: CartAdjustmentDto[];
}

/** Combined payload returned by `GET /api/checkout`. */
export interface CheckoutPayloadDto {
  context: CheckoutContextDto;
  quote: CheckoutQuoteDto;
}

/** Payload returned by `POST /api/checkout/orders`. */
export interface CheckoutOrderCreateResponseDto {
  orderNumber: string;
  clientSecret: string;
  currency: CurrencyCode;
  subtotal: number;
  shipping: number;
  total: number;
  expiresAt: string;
}

/** One line item snapshot returned on order status and completion views. */
export type CheckoutOrderItemDto = OrderLineItemDto;

/** Most recent payment failure details surfaced on `/checkout/complete`. */
export interface CheckoutOrderFailureDto {
  code: string | null;
  message: string;
}

/** Order status snapshot returned by `GET /api/checkout/orders/:orderNumber`. */
export interface CheckoutOrderStatusDto {
  orderNumber: string;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentGateway: PaymentGateway;
  currency: CurrencyCode;
  subtotal: number;
  shipping: number;
  discount: number;
  total: number;
  shippingAddress: OrderAddress | null;
  notes: string | null;
  digitalOnly: boolean;
  items: OrderLineItemDto[];
  lastPaymentFailure: CheckoutOrderFailureDto | null;
  cancelReason: OrderCancelReason | null;
  refundStatus: PaymentRefundStatus | null;
  createdAt: string;
  paidAt: string | null;
  cancelledAt: string | null;
  estimatedDeliveryMin: string | null;
  estimatedDeliveryMax: string | null;
}

/** Envelope returned by `GET /api/checkout`. */
export interface CheckoutResponse {
  data: CheckoutPayloadDto;
}

/** Envelope returned by `POST /api/checkout/orders`. */
export interface CreateCheckoutOrderResponse {
  data: CheckoutOrderCreateResponseDto;
}

/** Envelope returned by `GET /api/checkout/orders/:orderNumber`. */
export interface CheckoutOrderStatusResponse {
  data: CheckoutOrderStatusDto;
}

/** Outcome accepted by the test only fake Stripe webhook trigger. */
export type FakeStripeEventOutcome = "succeeded" | "failed";
