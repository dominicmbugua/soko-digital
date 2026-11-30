"""Money/stock actions run by staff (ops dashboard). All safe to repeat: they check status first."""
import re
import time
from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.db.models import Max, Q
from django.utils import timezone

from django.db import IntegrityError
from django.utils.text import slugify

from .models import MAX_PHOTOS_PER_LISTING, Listing, ListingPhoto, Order, Payment, Produce
from .utils import fee_for


class ServiceError(Exception):
    pass


def _return_stock(order):
    listing = Listing.objects.select_for_update().get(pk=order.listing_id)
    listing.qty_kg += order.qty_kg
    listing.save(update_fields=["qty_kg"])


def ops_action(order_id, action):
    """deliver: held -> delivered | release: dispute -> farmer paid | refund: held/dispute -> buyer refunded | cancel: unpaid -> cancelled"""
    S = Order.Status
    with transaction.atomic():
        order = Order.objects.select_for_update().get(pk=order_id)
        if action == "deliver" and order.status == S.PAYMENT_HELD:
            order.status = S.DELIVERED
        elif action == "release" and order.status == S.DISPUTED:
            order.fee = fee_for(order.produce_value)
            order.farmer_payout = order.produce_value - order.fee
            order.status = S.SETTLED
        elif action == "refund" and order.status in (S.PAYMENT_HELD, S.DISPUTED):
            order.status = S.REFUNDED
            _return_stock(order)
        elif action == "cancel" and order.status == S.AWAITING_PAYMENT:
            order.status = S.CANCELLED
            _return_stock(order)
        else:
            raise ServiceError(f"{order.ref} is '{order.get_status_display()}', so '{action}' isn't allowed.")
        order.save()
    return order


# ---------- Cancel orders nobody paid for ----------
_last_expiry = None            # monotonic time of the last busy-page run


def expire_unpaid(minutes=None):
    """Cancel orders that stayed unpaid too long and give the stock back. Returns how many were cancelled.

    Never touches a checkout that has an open M-Pesa prompt, or money that arrived and is waiting for review.
    Safe to run any time, as often as you like.
    """
    minutes = getattr(settings, "SOKO_UNPAID_EXPIRY_MINUTES", 30) if minutes is None else minutes
    now = timezone.now()
    protected = Payment.objects.filter(
        Q(status=Payment.Status.NEEDS_REVIEW)
        | Q(status=Payment.Status.PENDING, created__gte=now - timedelta(seconds=settings.MPESA_PROMPT_TIMEOUT))
    ).values("checkout_id")
    stale = (Order.objects.filter(status=Order.Status.AWAITING_PAYMENT, created__lt=now - timedelta(minutes=minutes))
             .exclude(checkout_id__in=protected).values_list("pk", flat=True))
    cancelled = 0
    for pk in list(stale):
        try:
            ops_action(pk, "cancel")
            cancelled += 1
        except (ServiceError, Order.DoesNotExist):
            pass                                    # it was paid or cancelled a moment ago
    return cancelled


def expire_unpaid_soon():
    """Same, but at most once a minute per server process. Called from busy pages so expiry still happens
    when no scheduled job is set up. (A scheduled `manage.py expire_unpaid` is still the tidy way.)"""
    global _last_expiry
    if _last_expiry is not None and time.monotonic() - _last_expiry < 60:
        return 0
    _last_expiry = time.monotonic()
    return expire_unpaid()


# ---------- Paying farmers (manual for now: ops sends the money, then records it here) ----------
def mark_payout(farmer_id, order_ids, amount, reference):
    """Record that we sent a farmer the money for these settled orders. Refuses if the list changed meanwhile."""
    reference = re.sub(r"\s", "", reference or "").upper()
    if not re.fullmatch(r"[A-Z0-9]{6,20}", reference):
        raise ServiceError("Enter the M-Pesa code of the transfer you sent (letters and numbers, e.g. UKPPH3K0GR).")
    with transaction.atomic():
        orders = list(Order.objects.select_for_update().filter(
            pk__in=order_ids, listing__farmer_id=farmer_id, status=Order.Status.SETTLED, paid_out_at__isnull=True))
        if not order_ids or len(orders) != len(set(order_ids)) or sum(o.farmer_payout for o in orders) != amount:
            raise ServiceError("That payout list changed (an order was paid or added). Reload the page and check the amount.")
        now = timezone.now()
        for o in orders:
            o.paid_out_at, o.payout_ref = now, reference
            o.save()
    return orders



# ---------- Farmer-added produce ----------
MAX_CUSTOM_PER_FARMER = 10
_NAME_OK = re.compile(r"^[A-Za-z][A-Za-z0-9 '&().,/-]{1,59}$")


def match_custom_produce(raw_name):
    """Check a typed-in product name and look for an existing match (any capitals, spacing or a simple
    singular/plural, e.g. "carrot" vs "Carrots"). Returns (clean_name, slug, existing_produce_or_None).
    Raises ServiceError with a message the farmer can read. Saves nothing."""
    name = re.sub(r"\s+", " ", raw_name or "").strip()
    if not _NAME_OK.match(name):
        raise ServiceError("Enter the produce name using letters (2 to 60 characters), e.g. Carrots.")
    name = name[0].upper() + name[1:]
    slug = slugify(name)[:50]
    if not slug:
        raise ServiceError("Enter the produce name using letters, e.g. Carrots.")

    variants = {slug, slug + "s", slug + "es"}
    if slug.endswith("es"):
        variants |= {slug[:-2], slug[:-1]}
    elif slug.endswith("s"):
        variants.add(slug[:-1])
    existing = Produce.objects.filter(slug__in=variants).first() or Produce.objects.filter(name__iexact=name).first()
    return name, slug, existing


def find_or_create_produce(farmer, raw_name):
    """The produce a farmer typed in because it is not in the dropdown.
    Returns (produce, created). An existing match is reused so the marketplace never fills up with duplicates."""
    name, slug, existing = match_custom_produce(raw_name)
    if existing:
        return existing, False
    if Produce.objects.filter(created_by=farmer).count() >= MAX_CUSTOM_PER_FARMER:
        raise ServiceError(f"You have already added {MAX_CUSTOM_PER_FARMER} new products. Please choose one from the list "
                           "or contact us to add more.")
    try:
        with transaction.atomic():
            return Produce.objects.create(slug=slug, name=name, is_custom=True, created_by=farmer), True
    except IntegrityError:                      # someone added the same product a moment ago
        return Produce.objects.get(slug=slug), False


# ---------- Duplicate listings ----------
def find_duplicate_listing(farmer, produce, grade, location):
    """A live listing of the farmer's with the same produce, grade and place (case-insensitive), else None."""
    return (Listing.objects.filter(farmer=farmer, produce=produce, grade=grade, location__iexact=location.strip(),
                                   is_active=True).select_related("produce").order_by("-created").first())


# ---------- Listing photos ----------
MAX_PHOTO_BYTES = 8 * 1024 * 1024
MAX_PHOTO_PIXELS = 40_000_000
FULL_SIZE, THUMB_SIZE = 1600, 640
_ALLOWED_FORMATS = {"JPEG", "PNG", "WEBP"}


def _jpeg(img, longest):
    """A copy of img shrunk to `longest` pixels, as JPEG bytes. Saving afresh drops EXIF, so GPS data is not kept."""
    from io import BytesIO
    from PIL import Image
    copy = img.copy()
    copy.thumbnail((longest, longest), Image.LANCZOS)
    out = BytesIO()
    copy.save(out, "JPEG", quality=82, optimize=True, progressive=True)
    return out.getvalue()


def process_photo(upload):
    """Validate an uploaded file and return (full_jpeg_bytes, thumb_jpeg_bytes).
    Only real JPEG/PNG/WEBP images are accepted, whatever the file is called."""
    from PIL import Image, ImageOps, UnidentifiedImageError

    if upload.size > MAX_PHOTO_BYTES:
        raise ServiceError("That photo is bigger than 8 MB. Try a smaller one.")
    try:
        img = Image.open(upload)
        if img.format not in _ALLOWED_FORMATS:
            raise ServiceError("Please use a JPG, PNG or WEBP photo.")
        if img.width * img.height > MAX_PHOTO_PIXELS:
            raise ServiceError("That photo is too large. Try a smaller one.")
        img.load()
        img = ImageOps.exif_transpose(img)             # honour the phone's rotation before the EXIF is dropped
        if img.mode in ("RGBA", "LA", "P"):            # flatten transparency onto white
            img = img.convert("RGBA")
            flat = Image.new("RGB", img.size, (255, 255, 255))
            flat.paste(img, mask=img.getchannel("A"))
            img = flat
        elif img.mode != "RGB":
            img = img.convert("RGB")
    except ServiceError:
        raise
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
        raise ServiceError("We couldn't read that file as a photo. Please choose a JPG, PNG or WEBP image.")
    return _jpeg(img, FULL_SIZE), _jpeg(img, THUMB_SIZE)


def add_photo(listing, upload):
    """Process and attach one photo to the listing (at the end). Raises ServiceError on any problem."""
    from django.core.files.base import ContentFile
    full, thumb = process_photo(upload)
    with transaction.atomic():
        locked = Listing.objects.select_for_update().get(pk=listing.pk)      # two uploads at once can't pass the limit
        count = locked.photos.count()
        if count >= MAX_PHOTOS_PER_LISTING:
            raise ServiceError(f"A listing can have up to {MAX_PHOTOS_PER_LISTING} photos.")
        last = locked.photos.aggregate(m=Max("position"))["m"]
        photo = ListingPhoto(listing=locked, position=0 if last is None else last + 1)
        photo.image.save("p.jpg", ContentFile(full), save=False)
        photo.thumb.save("t.jpg", ContentFile(thumb), save=False)
        photo.save()
    return photo


def make_cover(photo):
    """Move a photo to the front; the others keep their order behind it."""
    ordered = [photo] + [p for p in photo.listing.photos.all() if p.pk != photo.pk]
    for i, p in enumerate(ordered):
        if p.position != i:
            ListingPhoto.objects.filter(pk=p.pk).update(position=i)
