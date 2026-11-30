from django.conf import settings
from django.core.validators import MinValueValidator
from django.db import models
from django.db.models.signals import post_delete
from django.dispatch import receiver


class Profile(models.Model):
    """Extra info for every account: is this person a farmer or a buyer?"""

    FARMER = "farmer"
    BUYER = "buyer"
    ROLE_CHOICES = [(FARMER, "Farmer"), (BUYER, "Buyer")]

    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="profile")
    role = models.CharField(max_length=10, choices=ROLE_CHOICES)
    phone = models.CharField(max_length=12, help_text="Format 2547XXXXXXXX")
    location = models.CharField(max_length=80, blank=True)

    def __str__(self):
        return f"{self.user.get_username()} ({self.role})"


class Produce(models.Model):
    """A type of produce plus its usual price range (the reference prices)."""

    slug = models.SlugField(unique=True)
    name = models.CharField(max_length=60)
    ref_min = models.PositiveIntegerField(null=True, blank=True, help_text="Usual lowest price, KES per kg (leave blank if unknown)")
    ref_max = models.PositiveIntegerField(null=True, blank=True, help_text="Usual highest price, KES per kg (leave blank if unknown)")
    is_custom = models.BooleanField(default=False, help_text="Added by a farmer, not part of the starting list")
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name="custom_produce")

    class Meta:
        ordering = ["id"]
        verbose_name_plural = "produce"

    def __str__(self):
        return self.name

    @property
    def ref(self):
        """[min, max] if we know the usual range, else None (farmer-added produce has none until ops sets it)."""
        return [self.ref_min, self.ref_max] if self.ref_min is not None and self.ref_max is not None else None


class Listing(models.Model):
    GRADES = [("A", "A"), ("B", "B"), ("C", "C")]

    farmer = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="listings")
    produce = models.ForeignKey(Produce, on_delete=models.PROTECT, related_name="listings")
    location = models.CharField(max_length=80)
    grade = models.CharField(max_length=1, choices=GRADES)
    qty_kg = models.PositiveIntegerField(help_text="Kilograms still available")
    price_per_kg = models.PositiveIntegerField(validators=[MinValueValidator(1)])
    is_active = models.BooleanField(default=True)
    created = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created", "-id"]

    def __str__(self):
        return f"{self.produce.name} - {self.qty_kg} kg @ KES {self.price_per_kg}"

    @property
    def farmer_name(self):
        return self.farmer.get_full_name() or self.farmer.get_username()

    @property
    def cover(self):
        """The first photo (lowest position), or None. Uses the prefetch cache when the caller loaded it."""
        photos = list(self.photos.all())
        return photos[0] if photos else None


MAX_PHOTOS_PER_LISTING = 5


class ListingPhoto(models.Model):
    """A photo of the actual batch a farmer is selling. Photo 0 (lowest position) is the cover shown on the card."""

    listing = models.ForeignKey(Listing, on_delete=models.CASCADE, related_name="photos")
    image = models.ImageField(upload_to="listings/%Y/%m/", help_text="Full size, max 1600px")
    thumb = models.ImageField(upload_to="listings/%Y/%m/", help_text="Small version for cards, max 640px")
    position = models.PositiveSmallIntegerField(default=0)
    created = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["position", "id"]

    def __str__(self):
        return f"Photo {self.pk} of listing {self.listing_id}"


@receiver(post_delete, sender=ListingPhoto)
def _delete_photo_files(sender, instance, **kwargs):
    """Remove the files from disk when a photo row goes (also fires when its listing is deleted)."""
    for f in (instance.image, instance.thumb):
        if f:
            f.delete(save=False)


class Checkout(models.Model):
    """One checkout = one cart paid with one M-Pesa payment. It creates one Order per listing."""

    buyer = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="checkouts")
    phone = models.CharField(max_length=12)
    address = models.CharField(max_length=200, help_text="Where to deliver")
    note = models.CharField(max_length=300, blank=True)
    mpesa_receipt = models.CharField(max_length=30, blank=True)
    paid_at = models.DateTimeField(null=True, blank=True)
    created = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created", "-id"]

    def __str__(self):
        return self.ref

    @property
    def ref(self):
        return f"CHK-{self.pk:04d}"

    @property
    def is_paid(self):
        return self.paid_at is not None

    @property
    def produce_value(self):
        return sum(o.produce_value for o in self.orders.all())

    @property
    def delivery_fee(self):
        return sum(o.delivery_fee for o in self.orders.all())

    @property
    def total(self):
        return self.produce_value + self.delivery_fee


class Payment(models.Model):
    """One M-Pesa STK Push attempt for a checkout. A checkout can have several (e.g. a cancelled prompt, then a retry).

    This table is also the record of where the money was received: `paid_to` is the Paybill/Till
    that was charged, and `receipt` is the M-Pesa confirmation code Safaricom sends back.
    """

    class Status(models.TextChoices):
        PENDING = "PENDING", "Waiting for the buyer's PIN"
        SUCCESS = "SUCCESS", "Received"
        FAILED = "FAILED", "Failed"
        CANCELLED = "CANCELLED", "Cancelled by the buyer"
        TIMEOUT = "TIMEOUT", "Timed out"
        NEEDS_REVIEW = "NEEDS_REVIEW", "Money received, needs review"

    checkout = models.ForeignKey(Checkout, on_delete=models.PROTECT, related_name="payments")
    phone = models.CharField(max_length=12, help_text="The number that was asked to pay (2547XXXXXXXX)")
    amount = models.PositiveIntegerField(help_text="KES requested")
    status = models.CharField(max_length=14, choices=Status.choices, default=Status.PENDING)
    paid_to = models.CharField(max_length=60, blank=True, help_text="Paybill/Till that receives the money")
    simulated = models.BooleanField(default=False)
    merchant_request_id = models.CharField(max_length=60, blank=True)
    checkout_request_id = models.CharField(max_length=60, blank=True, db_index=True)
    receipt = models.CharField(max_length=30, blank=True, help_text="M-Pesa confirmation code")
    result_code = models.IntegerField(null=True, blank=True)
    result_desc = models.CharField(max_length=255, blank=True)
    raw_callback = models.JSONField(null=True, blank=True)
    last_query_at = models.DateTimeField(null=True, blank=True)
    created = models.DateTimeField(auto_now_add=True)
    updated = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created", "-id"]

    def __str__(self):
        return f"{self.checkout.ref} {self.get_status_display()} KES {self.amount}"


class Order(models.Model):
    class Status(models.TextChoices):
        AWAITING_PAYMENT = "AWAITING_PAYMENT", "Awaiting payment"
        PAYMENT_HELD = "PAYMENT_HELD", "Payment held"
        DELIVERED = "DELIVERED", "Delivered"
        SETTLED = "SETTLED", "Settled (farmer paid)"
        DISPUTED = "DISPUTED", "Disputed"
        REFUNDED = "REFUNDED", "Refunded"
        CANCELLED = "CANCELLED", "Cancelled"

    checkout = models.ForeignKey(Checkout, null=True, blank=True, on_delete=models.PROTECT, related_name="orders")
    listing = models.ForeignKey(Listing, on_delete=models.PROTECT, related_name="orders")
    buyer = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="orders")
    qty_kg = models.PositiveIntegerField()
    phone = models.CharField(max_length=12)
    produce_value = models.PositiveIntegerField(help_text="price x kg, KES")
    delivery_fee = models.PositiveIntegerField(help_text="KES")
    status = models.CharField(max_length=20, choices=Status.choices, default=Status.AWAITING_PAYMENT)
    mpesa_receipt = models.CharField(max_length=30, blank=True)
    fee = models.PositiveIntegerField(default=0, help_text="Our fee, KES (set when settled)")
    farmer_payout = models.PositiveIntegerField(default=0, help_text="KES (set when settled)")
    paid_out_at = models.DateTimeField(null=True, blank=True, help_text="When we sent the farmer their money")
    payout_ref = models.CharField(max_length=30, blank=True, help_text="M-Pesa code of the transfer to the farmer")
    created = models.DateTimeField(auto_now_add=True)
    updated = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created", "-id"]

    def __str__(self):
        return self.ref

    @property
    def ref(self):
        return f"ORD-{self.pk:04d}"

    @property
    def step(self):
        """Position on the 4-step tracker (Ordered, Paid, Delivered, Confirmed); -1 if it left the normal path."""
        return {"AWAITING_PAYMENT": 0, "PAYMENT_HELD": 1, "DELIVERED": 2, "SETTLED": 3, "DISPUTED": 2}.get(self.status, -1)

    @property
    def total(self):
        return self.produce_value + self.delivery_fee


class ContactMessage(models.Model):
    """A message sent from the public Contact page. Read these in the admin."""

    TOPICS = [("general", "General question"), ("farmer", "I'm a farmer"), ("buyer", "I'm a buyer"),
              ("order", "A problem with an order"), ("partner", "Partnership or media")]

    name = models.CharField(max_length=80)
    contact = models.CharField("Email or phone", max_length=120)
    topic = models.CharField(max_length=10, choices=TOPICS, default="general")
    message = models.TextField(max_length=2000)
    handled = models.BooleanField(default=False, help_text="Tick once someone has replied.")
    created = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["handled", "-created"]

    def __str__(self):
        return f"{self.name}: {self.get_topic_display()}"
