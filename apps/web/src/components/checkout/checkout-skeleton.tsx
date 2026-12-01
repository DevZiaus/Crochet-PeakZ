import { Container } from "@/components/container";
import { Skeleton } from "@/components/ui/skeleton";

/** Warm themed loading skeleton for `/checkout` and `/checkout/complete`. */
export function CheckoutSkeleton() {
  return (
    <Container className="py-10 sm:py-14">
      <div className="mx-auto max-w-3xl space-y-6" aria-busy="true">
        <div className="space-y-2">
          <Skeleton className="h-4 w-36" />
          <Skeleton className="h-9 w-48" />
          <Skeleton className="h-5 w-80 max-w-full" />
        </div>

        <div className="space-y-6">
          {[1, 2, 3].map((step) => (
            <div
              key={step}
              className="rounded-xl border border-border bg-card p-6 shadow-sm"
            >
              <Skeleton className="mb-4 h-6 w-44" />
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Skeleton className="h-11 w-full" />
                <Skeleton className="h-11 w-full" />
                <Skeleton className="h-11 w-full md:col-span-2" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </Container>
  );
}
