package ca.amartian.quickdot.room;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.Collection;
import java.util.HexFormat;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/**
 * In-memory room. {@code expiresAt} is fixed at creation (spec §4) — it never
 * extends for late joiners.
 */
public final class Room {

    private static final SecureRandom RANDOM = new SecureRandom();

    private final String code;
    private final Instant createdAt;
    private final Instant expiresAt;
    /** Hashed creator IP, for the per-IP concurrent-room limit; null if not tracked. */
    private final String creatorKey;
    private final Map<String, Participant> participants = new ConcurrentHashMap<>();
    private final AtomicInteger itemCount = new AtomicInteger();
    /** Declared bytes of every file this room has accepted for relay. */
    private final AtomicLong bytesReserved = new AtomicLong();
    /**
     * Handed only to whoever created the room (POST /api/rooms). Proves the
     * right to end the room for everyone; never broadcast.
     */
    private final String hostToken;

    /**
     * Who sent each transfer id and who still owes a receipt for it. Ids only,
     * no content; gone with the room, and bounded by the room's item cap.
     */
    private final Map<String, Delivery> deliveries = new ConcurrentHashMap<>();

    private record Delivery(String senderId, Set<String> awaiting) {
    }

    /** Set when the room drops to zero participants; cleared if someone rejoins. */
    private volatile Instant emptiedAt;
    /** Keeps an empty room alive until then, for someone whose connection dropped to come back. */
    private volatile Instant heldUntil = Instant.MIN;

    public Room(String code, Instant createdAt, Duration ttl) {
        this(code, createdAt, ttl, null);
    }

    public Room(String code, Instant createdAt, Duration ttl, String creatorKey) {
        this.code = code;
        this.createdAt = createdAt;
        this.expiresAt = createdAt.plus(ttl);
        this.creatorKey = creatorKey;
        byte[] token = new byte[16];
        RANDOM.nextBytes(token);
        this.hostToken = HexFormat.of().formatHex(token);
    }

    public String code() {
        return code;
    }

    public Instant createdAt() {
        return createdAt;
    }

    public Instant expiresAt() {
        return expiresAt;
    }

    public String creatorKey() {
        return creatorKey;
    }

    public String hostToken() {
        return hostToken;
    }

    /** Constant-time check, so response timing can't be used to guess the token. */
    public boolean isHostToken(String candidate) {
        return candidate != null && MessageDigest.isEqual(
                hostToken.getBytes(StandardCharsets.UTF_8), candidate.getBytes(StandardCharsets.UTF_8));
    }

    public boolean isExpired(Instant now) {
        return !now.isBefore(expiresAt);
    }

    public void addParticipant(Participant participant) {
        participants.put(participant.id(), participant);
        emptiedAt = null;
    }

    public void removeParticipant(String participantId, Instant now) {
        participants.remove(participantId);
        if (participants.isEmpty()) {
            emptiedAt = now;
        }
    }

    /** Someone vanished without leaving (reload, sleep, lost signal); hold the room for them. */
    public void holdUntil(Instant until) {
        if (until.isAfter(heldUntil)) {
            heldUntil = until;
        }
    }

    public int participantCount() {
        return participants.size();
    }

    public Collection<Participant> participants() {
        return participants.values();
    }

    public boolean isEmptyPastGrace(Instant now, Duration grace) {
        Instant snapshot = emptiedAt;
        return snapshot != null && !now.isBefore(snapshot.plus(grace)) && !now.isBefore(heldUntil);
    }

    /**
     * Records a send (or a retry) of {@code transferId}. Refuses if someone
     * else already used that id, so one participant can't overwrite another's
     * file in everyone's feed.
     */
    public boolean claimDelivery(String transferId, String senderId, Set<String> recipientIds) {
        Set<String> awaiting = ConcurrentHashMap.newKeySet();
        awaiting.addAll(recipientIds);
        return deliveries.compute(transferId, (id, current) ->
                current == null || current.senderId().equals(senderId) ? new Delivery(senderId, awaiting) : current)
                .senderId().equals(senderId);
    }

    /**
     * Takes one recipient's receipt and returns who to forward it to. Empty if
     * they weren't a recipient or already reported.
     */
    public Optional<String> takeReceipt(String transferId, String recipientId) {
        Delivery delivery = deliveries.get(transferId);
        if (delivery == null || !delivery.awaiting().remove(recipientId)) {
            return Optional.empty();
        }
        return Optional.of(delivery.senderId());
    }

    public int itemCount() {
        return itemCount.get();
    }

    /**
     * Reserves {@code bytes} of this room's relay budget unless that would push
     * the total past {@code max}. Bounds how much bandwidth one room can burn
     * however many files it sends (spec §6, ADR-0029).
     */
    public boolean tryReserveBytes(long bytes, long max) {
        while (true) {
            long current = bytesReserved.get();
            if (current + bytes > max) {
                return false;
            }
            if (bytesReserved.compareAndSet(current, current + bytes)) {
                return true;
            }
        }
    }

    /** Gives back a reservation when the file was refused after the budget check. */
    public void releaseBytes(long bytes) {
        bytesReserved.addAndGet(-bytes);
    }

    public long bytesReserved() {
        return bytesReserved.get();
    }

    /** Gives back an item slot when a file was refused after the item cap check. */
    public void releaseItem() {
        itemCount.decrementAndGet();
    }

    /** Atomically increments the item count unless it's already at {@code max} (spec §6). */
    public boolean tryIncrementItemCount(int max) {
        while (true) {
            int current = itemCount.get();
            if (current >= max) {
                return false;
            }
            if (itemCount.compareAndSet(current, current + 1)) {
                return true;
            }
        }
    }
}
