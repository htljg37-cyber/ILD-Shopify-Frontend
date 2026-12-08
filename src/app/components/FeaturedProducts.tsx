import {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {

  ArrowRight,

  CheckCircle2,

  ShoppingCart,

  Sparkles,

  Star,

  Truck,

  X,

} from 'lucide-react';

import {addToCart, createCart, getProducts} from '../../lib/shopify';

import {getShippingLabel} from '../../lib/shipping';



function getOptimizedProductImage(url = '', width = 560) {

  if (!url) return '';



  try {

    const imageUrl = new URL(url);

    if (imageUrl.hostname.includes('cdn.shopify.com')) {

      imageUrl.searchParams.set('width', String(width));

    }

    return imageUrl.toString();

  } catch {

    return url;

  }

}



function isProductAvailable(product: any): boolean {
  return Boolean(
    product?.availableForSale &&
    !product?.isOutOfStock &&
    (
      product?.displayVariant?.availableForSale ||
      product?.selectedVariant?.availableForSale ||
      product?.variants?.some(
        (variant: any) => variant?.availableForSale && !variant?.isOutOfStock
      )
    )
  );
}

function getCategoryLabel(product: any): string {

  const tags: unknown[] = Array.isArray(product?.tags) ? product.tags : [];

  const categoryTag = tags.find(

    (tag): tag is string =>

      typeof tag === 'string' && /^category_\S/i.test(tag.trim())

  );



  if (typeof categoryTag !== 'string') return '';



  return categoryTag

    .trim()

    .replace(/^category_/i, '')

    .replace(/[_-]+/g, ' ')

    .trim()

    .replace(/\b\w/g, (letter) => letter.toUpperCase());

}



// Lowest and highest variant price, for showing "$49.99 – $139.99" on cards
// when a product's variants have different prices.
function getVariantPriceRange(product: any) {
  const prices: number[] = [];
  const add = (amount: unknown) => {
    const value = Number(amount);
    if (Number.isFinite(value) && value > 0) prices.push(value);
  };
  add(product?.priceRange?.minVariantPrice?.amount);
  add(product?.priceRange?.maxVariantPrice?.amount);
  for (const variant of product?.variants || []) add(variant?.price?.amount);
  if (!prices.length) return {minPrice: 0, maxPrice: 0, hasPriceRange: false};
  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  return {minPrice, maxPrice, hasPriceRange: maxPrice - minPrice >= 0.01};
}

function getPriceInfo(product: any) {

  const selectedVariant =
    product?.displayVariant ||
    product?.selectedVariant ||
    product?.variants?.find(
      (variant: any) => variant?.availableForSale && !variant?.isOutOfStock
    ) ||
    product?.variants?.[0];

  const price = Number(

    selectedVariant?.price?.amount ||

      product?.priceRange?.minVariantPrice?.amount ||

      0

  );

  const compareAtPrice = Number(

    selectedVariant?.compareAtPrice?.amount ||

      product?.compareAtPriceRange?.minVariantPrice?.amount ||

      0

  );

  const {minPrice, maxPrice, hasPriceRange} = getVariantPriceRange(product);
  // With a price range the card shows "min – max", so a single variant's
  // sale price would be misleading.
  const hasCompareAtPrice =
    !hasPriceRange &&
    Number.isFinite(compareAtPrice) &&
    compareAtPrice > price;



  return {
    price,
    minPrice,
    maxPrice,
    hasPriceRange,
    compareAtPrice,
    hasCompareAtPrice,

    discountPercent: hasCompareAtPrice

      ? Math.round(((compareAtPrice - price) / compareAtPrice) * 100)

      : 0,

  };

}



async function saveCustomerCart(cart: any) {

  if (!cart?.id) return;



  try {

    await fetch('/api/cart/save', {

      method: 'POST',

      headers: {'Content-Type': 'application/json'},

      body: JSON.stringify({cart_id: cart.id, cart_data: cart}),

    });

  } catch {

    console.warn('Cart could not be synced.');

  }

}



const FeaturedProductCard = memo(function FeaturedProductCard({

  product,

  index,

  categoryCount,

  isAdding,

  isAdded,

  onQuickAdd,

}: {

  product: any;

  index: number;

  categoryCount: number;

  isAdding: boolean;

  isAdded: boolean;

  onQuickAdd: (product: any) => void;

}) {

  const isOutOfStock = !isProductAvailable(product);

  const {
    price,
    minPrice,
    maxPrice,
    hasPriceRange,
    compareAtPrice,
    hasCompareAtPrice,
    discountPercent,
  } = getPriceInfo(product);

  const shippingLabel = getShippingLabel(product);

  const categoryLabel = getCategoryLabel(product);



  return (

    <article

      className={`group relative overflow-hidden rounded-2xl border border-[#EAE7DF] bg-white shadow-[0_4px_14px_rgba(17,17,17,0.04)] sm:rounded-3xl sm:shadow-[0_8px_20px_rgba(17,17,17,0.05)] [content-visibility:auto] [contain-intrinsic-size:560px] ${

        isOutOfStock ? 'opacity-80' : ''

      } ${

        index >= Math.max(4, categoryCount)

          ? 'hidden lg:block'

          : index >= Math.max(2, categoryCount)

            ? 'hidden sm:block'

            : ''

      }`}

    >

      <div className="relative aspect-square overflow-hidden bg-[#F8F7F4]">

        <a

          href={`/product/${product.handle}`}

          aria-label={`View ${product.title}`}

          className="block h-full"

        >

          {(product?.displayImage || product?.featuredImage)?.url ? (

            <img

              src={getOptimizedProductImage((product?.displayImage || product?.featuredImage).url, 560)}

              alt={(product?.displayImage || product?.featuredImage)?.altText || product.title}

              loading="lazy"

              decoding="async"

              width="560"

              height="560"

              className={`h-full w-full object-cover ${

                isOutOfStock ? 'grayscale opacity-70' : ''

              }`}

            />

          ) : (

            <span className="flex h-full items-center justify-center text-sm text-[#717182]">

              No image

            </span>

          )}

        </a>



        {isOutOfStock ? (

          <span className="absolute left-2 right-2 top-2 rounded-full bg-[#111111] px-2 py-1 text-center text-[10px] font-extrabold uppercase tracking-[0.12em] text-white sm:left-4 sm:right-4 sm:top-4 sm:px-4 sm:py-2 sm:text-xs sm:tracking-[0.16em]">

            Out of Stock

          </span>

        ) : categoryLabel ? (

          <span className="absolute left-4 top-4 hidden items-center gap-1.5 rounded-full bg-[#0F5A46] sm:flex px-3 py-1.5 text-xs font-bold text-white shadow-[0_6px_14px_rgba(15,90,70,0.18)]">

            <Star className="h-3.5 w-3.5 fill-[#C8A45D] text-[#C8A45D]" />

            {categoryLabel}

          </span>

        ) : null}



        {hasCompareAtPrice && !isOutOfStock && (

          <span className="absolute left-2 top-2 rounded-full bg-[#C8A45D] px-2 py-1 text-[10px] font-extrabold uppercase tracking-[0.08em] text-white sm:left-auto sm:right-4 sm:top-4 sm:px-3 sm:py-1.5 sm:text-xs sm:tracking-[0.12em]">

            Save {discountPercent}%

          </span>

        )}



        <div className="absolute bottom-2 right-2 opacity-100 transition-opacity sm:inset-x-4 sm:bottom-4 duration-200 lg:opacity-0 lg:group-hover:opacity-100 lg:focus-within:opacity-100">

          <button

            type="button"

            onClick={() => onQuickAdd(product)}

            disabled={isAdding || isOutOfStock}

            aria-label={isOutOfStock ? 'Out of stock' : `Quick add ${product.title} to cart`}
            className={`flex h-9 w-9 items-center justify-center rounded-full text-sm font-bold text-white shadow-[0_6px_14px_rgba(15,90,70,0.25)] sm:h-11 sm:w-full sm:gap-2 sm:rounded-xl sm:px-5 sm:tracking-wide ${

              isOutOfStock

                ? 'cursor-not-allowed bg-[#717182]'

                : isAdded

                  ? 'bg-[#126B54]'

                  : 'bg-[#0F5A46] hover:bg-[#126B54]'

            }`}

          >

            {isAdded ? (

              <CheckCircle2 className="h-4 w-4" />

            ) : (

              <ShoppingCart className="h-4 w-4" />

            )}

            <span className="hidden sm:inline">{isOutOfStock

              ? 'Out of Stock'

              : isAdding

                ? 'Adding...'

                : isAdded

                  ? 'Added'

                  : 'Quick Add'}</span>

          </button>

        </div>

      </div>



      <div className="p-2.5 sm:p-5">

        <a href={`/product/${product.handle}`}>

          <h3 className="mb-1 line-clamp-2 text-[13px] font-semibold leading-snug tracking-tight text-[#111111] transition-colors hover:text-[#0F5A46] sm:mb-3 sm:text-base sm:font-bold md:text-lg">

            {product.title}

          </h3>

        </a>



        <div className="flex flex-wrap items-baseline gap-x-1.5 sm:mb-3 sm:gap-2">

          <span className="text-sm font-extrabold text-[#111111] sm:text-2xl">

            {hasPriceRange
              ? `$${minPrice.toFixed(2)} – $${maxPrice.toFixed(2)}`
              : `$${price.toFixed(2)}`}

          </span>

          {hasCompareAtPrice && (

            <span className="text-xs font-semibold text-[#9CA3AF] line-through sm:text-sm sm:font-bold">

              ${compareAtPrice.toFixed(2)}

            </span>

          )}

        </div>



        <div className="hidden items-center justify-between gap-3 sm:flex">

          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#E7F0EB] px-3 py-1 text-xs font-bold text-[#0F5A46]">

            <Truck className="h-3.5 w-3.5" />

            {shippingLabel}

          </span>

          <a

            href={`/product/${product.handle}`}

            className="text-xs font-semibold text-[#717182] hover:text-[#0F5A46]"

          >

            {isOutOfStock ? 'Unavailable' : 'View Details'}

          </a>

        </div>

      </div>

    </article>

  );

});



const PreviewCard = memo(function PreviewCard({product}: {product: any}) {

  return (

    <div className="overflow-hidden rounded-2xl border border-[#EAE7DF] bg-white shadow-[0_6px_16px_rgba(17,17,17,0.035)] sm:rounded-3xl [content-visibility:auto] [contain-intrinsic-size:260px]">

      <div className="aspect-square overflow-hidden bg-[#F8F7F4]">

        {(product?.displayImage || product?.featuredImage)?.url ? (

          <img

            src={getOptimizedProductImage((product?.displayImage || product?.featuredImage).url, 320)}

            alt={(product?.displayImage || product?.featuredImage)?.altText || product.title}

            loading="lazy"

            decoding="async"

            width="320"

            height="320"

            className="h-full w-full object-cover"

          />

        ) : (

          <div className="flex h-full items-center justify-center text-sm text-[#717182]">

            No image

          </div>

        )}

      </div>

    </div>

  );

});



export function FeaturedProducts() {

  const [products, setProducts] = useState<any[]>([]);

  const [loading, setLoading] = useState(true);

  const [addingId, setAddingId] = useState('');

  const [addedId, setAddedId] = useState('');

  const [message, setMessage] = useState('');

  const [cartToast, setCartToast] = useState<{

    title: string;

    image?: string;

  } | null>(null);

  const toastTimer = useRef<number | null>(null);

  const addedTimer = useRef<number | null>(null);

  const addingProductRef = useRef(false);



  useEffect(() => {

    let active = true;



    async function loadProducts() {

      try {

        const data = await getProducts();

        if (active) setProducts(Array.isArray(data) ? data : []);

      } catch {

        if (active) setProducts([]);

      } finally {

        if (active) setLoading(false);

      }

    }



    loadProducts();



    return () => {

      active = false;

      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);

      if (addedTimer.current !== null) window.clearTimeout(addedTimer.current);

    };

  }, []);



  const {featuredProducts, mainProductCount, categoryCount} = useMemo(() => {

    const availableProducts = products.filter(isProductAvailable);

    const sortedProducts = [...availableProducts].sort(

      (a, b) =>

        new Date(b.createdAt || 0).getTime() -

        new Date(a.createdAt || 0).getTime()

    );

    const groups = new Map<string, any[]>();

    const uncategorized: any[] = [];

    const seen = new Set<string>();



    for (const product of sortedProducts) {

      if (!product?.id || seen.has(product.id)) continue;

      seen.add(product.id);

      const category = getCategoryLabel(product).toLowerCase();

      if (!category) {

        uncategorized.push(product);

        continue;

      }

      const group = groups.get(category);

      if (group) group.push(product);

      else groups.set(category, [product]);

    }



    const mainProductCount = Math.max(8, groups.size);

    const limit = mainProductCount + 4;

    const selected: any[] = [];

    const categoryGroups = Array.from(groups.values());



    for (let round = 0; selected.length < limit; round += 1) {

      let added = false;

      for (const group of categoryGroups) {

        if (selected.length >= limit) break;

        if (group[round]) {

          selected.push(group[round]);

          added = true;

        }

      }

      if (!added) break;

    }

    selected.push(...uncategorized.slice(0, limit - selected.length));



    return {

      featuredProducts: selected,

      mainProductCount,

      categoryCount: groups.size,

    };

  }, [products]);



  const mainProducts = featuredProducts.slice(0, mainProductCount);

  const previewProducts = featuredProducts.slice(

    mainProductCount,

    mainProductCount + 4

  );



  const showCartToast = useCallback((product: any) => {

    setCartToast({

      title: product.title,

      image: getOptimizedProductImage((product?.displayImage || product?.featuredImage)?.url, 120),

    });



    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);

    toastTimer.current = window.setTimeout(() => {

      setCartToast(null);

      toastTimer.current = null;

    }, 3500);

  }, []);



  const markProductAdded = useCallback((productId: string) => {

    setAddedId(productId);



    if (addedTimer.current !== null) window.clearTimeout(addedTimer.current);

    addedTimer.current = window.setTimeout(() => {

      setAddedId('');

      addedTimer.current = null;

    }, 2000);

  }, []);



  const handleQuickAdd = useCallback(
    async (product: any) => {
      const isOutOfStock = !isProductAvailable(product);

      const quickAddVariant =
        product?.displayVariant ||
        product?.selectedVariant ||
        product?.variants?.find(
          (variant: any) => variant?.availableForSale && !variant?.isOutOfStock
        ) ||
        product?.variants?.[0];

      const variantId = quickAddVariant?.id || '';



      if (isOutOfStock || !variantId || addingProductRef.current) return;



      addingProductRef.current = true;

      setAddingId(product.id);

      setMessage('');



      try {

        const currentCartId = localStorage.getItem('shopify_cart_id');

        let updatedCart = currentCartId

          ? await addToCart(currentCartId, variantId, 1)

          : await createCart(variantId, 1);



        if (!updatedCart || updatedCart.error) {

          if (currentCartId) {

            localStorage.removeItem('shopify_cart_id');

            updatedCart = await createCart(variantId, 1);

          }



          if (!updatedCart || updatedCart.error) {

            throw new Error(updatedCart?.message || 'Unable to add product');

          }

        }



        localStorage.setItem('shopify_cart_id', updatedCart.id);

        localStorage.setItem(

          'shopify_cart_quantity',

          String(updatedCart.totalQuantity || 1)

        );

        window.dispatchEvent(new Event('cartUpdated'));

        showCartToast(product);

        markProductAdded(product.id);

        void saveCustomerCart(updatedCart);

      } catch (error) {

        console.error(error);

        setMessage('The product could not be added. Please try again.');

      } finally {

        addingProductRef.current = false;

        setAddingId('');

      }

    },

    [markProductAdded, showCartToast]

  );



  return (

    <section className="performance-section relative overflow-hidden bg-[#F7F5F0] pb-6 pt-8 md:pb-8 md:pt-10 [content-visibility:auto] [contain-intrinsic-size:1500px]">

      <div className="container relative z-10 mx-auto px-3 sm:px-4 md:px-6">

        <div className="mb-5 md:mb-12">

          <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-[#0F5A46]/15 bg-white px-3 py-1.5 shadow-sm md:mb-4 md:px-4 md:py-2">

            <Sparkles className="h-4 w-4 text-[#C8A45D]" />

            <span className="text-xs font-bold uppercase tracking-[0.14em] text-[#0F5A46]">

              Explore the Catalog

            </span>

          </div>



          <h2 className="mb-2 text-[1.75rem] font-bold leading-tight tracking-tight text-[#111111] md:mb-3 md:text-5xl">

            Catalog

          </h2>



          <p className="max-w-xl text-sm text-[#717182] md:text-base">

            Discover products currently available for collectors, enthusiasts,

            and everyday shoppers.

          </p>

        </div>



        {message && (

          <p

            role="alert"

            className="mb-5 rounded-xl border border-[#D9AAA4] bg-[#FFF3F1] px-4 py-3 text-sm font-semibold text-[#8E342B]"

          >

            {message}

          </p>

        )}



        {loading ? (

          <div className="grid grid-cols-2 gap-3 sm:gap-5 lg:grid-cols-4 lg:gap-7">

            {Array.from({length: 4}).map((_, index) => (

              <div

                key={index}

                className="h-[250px] rounded-2xl bg-[#E7E5DF] sm:h-[520px] sm:rounded-3xl"

              />

            ))}

          </div>

        ) : featuredProducts.length === 0 ? (

          <div className="rounded-3xl border border-[#EAE7DF] bg-white p-10 text-center">

            <p className="text-[#717182]">No available featured products found yet.</p>

          </div>

        ) : (

          <>

            <div className="grid grid-cols-2 gap-3 sm:gap-5 lg:grid-cols-4 lg:gap-7">

              {mainProducts.map((product, index) => (

                <FeaturedProductCard

                  key={product.id}

                  product={product}

                  index={index}

                  categoryCount={categoryCount}

                  isAdding={addingId === product.id}

                  isAdded={addedId === product.id}

                  onQuickAdd={handleQuickAdd}

                />

              ))}

            </div>



            {previewProducts.length > 0 && (

              <div className="relative mt-5 h-48 overflow-hidden rounded-[2rem] sm:mt-8 sm:h-64 [content-visibility:auto] [contain-intrinsic-size:256px]">

                <div className="pointer-events-none grid grid-cols-2 gap-3 opacity-40 sm:gap-5 lg:grid-cols-4 lg:gap-7">

                  {previewProducts.map((product) => (

                    <PreviewCard key={product.id} product={product} />

                  ))}

                </div>



                <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-transparent via-[#F7F5F0]/35 to-[#F7F5F0]" />



                <div className="absolute inset-x-0 top-8 flex justify-center px-4">

                  <a

                    href="/catalog"

                    className="inline-flex items-center rounded-2xl bg-[#0F5A46] px-6 py-3.5 text-sm font-bold text-white sm:px-7 sm:py-4 sm:text-base shadow-[0_10px_22px_rgba(15,90,70,0.2)] transition-colors hover:bg-[#126B54]"

                  >

                    Explore Full Inventory

                    <ArrowRight className="ml-2 h-5 w-5" />

                  </a>

                </div>

              </div>

            )}

          </>

        )}

      </div>



      {cartToast && (

        <div

          role="status"

          aria-live="polite"

          className="fixed right-5 top-24 z-[99999] w-[calc(100%-2.5rem)] max-w-sm overflow-hidden rounded-2xl border border-[#D5DDD8] bg-white shadow-[0_14px_32px_rgba(17,17,17,0.15)]"

        >

          <div className="flex gap-4 p-4">

            <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[#F8F7F3]">

              {cartToast.image ? (

                <img

                  src={cartToast.image}

                  alt=""

                  decoding="async"

                  width="120"

                  height="120"

                  className="h-full w-full object-cover"

                />

              ) : (

                <CheckCircle2 className="h-6 w-6 text-[#0F5A46]" />

              )}

            </div>



            <div className="min-w-0 flex-1">

              <p className="text-sm font-extrabold text-[#111111]">

                Added to cart

              </p>

              <p className="mt-1 line-clamp-2 text-sm text-[#717182]">

                {cartToast.title}

              </p>

              <a

                href="/cart"

                className="mt-2 inline-flex text-sm font-bold text-[#0F5A46] hover:underline"

              >

                View Cart →

              </a>

            </div>



            <button

              type="button"

              onClick={() => setCartToast(null)}

              aria-label="Close notification"

              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#F2F3F1] text-[#717182] transition-colors hover:bg-[#0F5A46] hover:text-white"

            >

              <X className="h-4 w-4" />

            </button>

          </div>

        </div>

      )}

    </section>

  );

}