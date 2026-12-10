package ca.amartian.quickdot.ws;

import ca.amartian.quickdot.audit.AuditLog;
import ca.amartian.quickdot.audit.IpHasher;
import ca.amartian.quickdot.relay.BlockedExtensions;
import ca.amartian.quickdot.relay.ChunkFrame;
import ca.amartian.quickdot.relay.FileTransfer;
import ca.amartian.quickdot.relay.FileTransferRegistry;
import ca.amartian.quickdot.relay.MimeSniffer;
import ca.amartian.quickdot.relay.TextRateLimiter;
import ca.amartian.quickdot.relay.UploadRateLimiter;
import ca.amartian.quickdot.room.Participant;
import ca.amartian.quickdot.room.Room;
import ca.amartian.quickdot.room.RoomFullException;
import ca.amartian.quickdot.room.RoomRegistry;
import ca.amartian.quickdot.ws.protocol.ErrorMessage;
import ca.amartian.quickdot.ws.protocol.FileAbortedMessage;
import ca.amartian.quickdot.ws.protocol.FileAcceptedMessage;
import ca.amartian.quickdot.ws.protocol.FileEndMessage;
import ca.amartian.quickdot.ws.protocol.FileReceiptMessage;
import ca.amartian.quickdot.ws.protocol.FileRelayedMessage;
import ca.amartian.quickdot.ws.protocol.FileStartMessage;
import ca.amartian.quickdot.ws.protocol.JoinedMessage;
import ca.amartian.quickdot.ws.protocol.LeftMessage;
import ca.amartian.quickdot.ws.protocol.OutgoingTextMessage;
import ca.amartian.quickdot.ws.protocol.ParticipantView;
import ca.amartian.quickdot.ws.protocol.RoomEndedMessage;
import ca.amartian.quickdot.ws.protocol.WelcomeMessage;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.locks.LockSupport;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.AbstractWebSocketHandler;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * One connection per participant at {@code /ws/{roomCode}} (spec §5).
 * Extends {@code AbstractWebSocketHandler} directly (not {@code
 * TextWebSocketHandler}) because file-chunk frames (Stage 4) are binary.
 */
@Component
public class QuickDotWebSocketHandler extends AbstractWebSocketHandler {

    static final String ATTR_PARTICIPANT_ID = "participantId";
    /** The thread-safe wrapper every outbound send must go through (see {@link #outbound}). */
    static final String ATTR_OUTBOUND = "outboundSession";
    /** Longest a sender is held back waiting for a slow receiver to drain before we stop waiting. */
    private static final long BACKPRESSURE_MAX_WAIT_NANOS = 10_000_000_000L;
    private static final long BACKPRESSURE_POLL_NANOS = 2_000_000L;

    private final RoomRegistry roomRegistry;
    private final FunNameGenerator nameGenerator;
    private final SessionRegistry sessionRegistry;
    private final TextRateLimiter textRateLimiter;
    private final UploadRateLimiter uploadRateLimiter;
    private final FileTransferRegistry fileTransferRegistry;
    private final BlockedExtensions blockedExtensions;
    private final MimeSniffer mimeSniffer;
    private final ObjectMapper objectMapper;
    private final AuditLog auditLog;
    private final IpHasher ipHasher;
    private final int maxItemsPerRoom;
    private final long maxFileSizeBytes;
    private final long maxRoomBytes;
    private final int sendTimeLimitMs;
    private final int sendBufferLimitBytes;
    private final int sendSoftLimitBytes;

    public QuickDotWebSocketHandler(
            RoomRegistry roomRegistry,
            FunNameGenerator nameGenerator,
            SessionRegistry sessionRegistry,
            TextRateLimiter textRateLimiter,
            UploadRateLimiter uploadRateLimiter,
            FileTransferRegistry fileTransferRegistry,
            BlockedExtensions blockedExtensions,
            MimeSniffer mimeSniffer,
            ObjectMapper objectMapper,
            AuditLog auditLog,
            IpHasher ipHasher,
            @Value("${room.max-items:200}") int maxItemsPerRoom,
            @Value("${relay.file.max-size-bytes:104857600}") long maxFileSizeBytes,
            @Value("${relay.room.max-bytes:1073741824}") long maxRoomBytes,
            @Value("${ws.send-time-limit-ms:15000}") int sendTimeLimitMs,
            @Value("${ws.send-buffer-limit-bytes:8388608}") int sendBufferLimitBytes,
            @Value("${ws.send-soft-limit-bytes:2097152}") int sendSoftLimitBytes) {
        this.roomRegistry = roomRegistry;
        this.nameGenerator = nameGenerator;
        this.sessionRegistry = sessionRegistry;
        this.textRateLimiter = textRateLimiter;
        this.uploadRateLimiter = uploadRateLimiter;
        this.fileTransferRegistry = fileTransferRegistry;
        this.blockedExtensions = blockedExtensions;
        this.mimeSniffer = mimeSniffer;
        this.objectMapper = objectMapper;
        this.auditLog = auditLog;
        this.ipHasher = ipHasher;
        this.maxItemsPerRoom = maxItemsPerRoom;
        this.maxFileSizeBytes = maxFileSizeBytes;
        this.maxRoomBytes = maxRoomBytes;
        this.sendTimeLimitMs = sendTimeLimitMs;
        this.sendBufferLimitBytes = sendBufferLimitBytes;
        this.sendSoftLimitBytes = sendSoftLimitBytes;
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) throws Exception {
        String roomCode = (String) session.getAttributes().get(RoomCodeHandshakeInterceptor.ATTR_ROOM_CODE);
        Optional<Room> roomOpt = roomRegistry.findActiveRoom(roomCode);
        if (roomOpt.isEmpty()) {
            sendQuiet(session, ErrorMessage.of("ROOM_NOT_FOUND", "Room not found or expired"));
            session.close(CloseStatus.NORMAL);
            return;
        }

        Participant participant;
        try {
            participant = roomRegistry.join(roomCode, nameGenerator.generate(), clientIp(session));
        } catch (RoomFullException e) {
            sendQuiet(session, ErrorMessage.of("ROOM_FULL", "Room is full"));
            session.close(CloseStatus.NORMAL);
            return;
        }

        // A raw WebSocketSession allows one writer at a time. The keep-alive ping,
        // text relays and file-chunk relays all write from different threads, so
        // every outbound send goes through this wrapper, which serializes them.
        WebSocketSession outbound = new ConcurrentWebSocketSessionDecorator(
                session, sendTimeLimitMs, sendBufferLimitBytes);
        session.getAttributes().put(ATTR_PARTICIPANT_ID, participant.id());
        session.getAttributes().put(ATTR_OUTBOUND, outbound);
        sessionRegistry.register(participant.id(), outbound);
        auditLog.participantJoined(roomCode, ipHasher.hash(participant.ip()));

        Room room = roomOpt.get();
        List<ParticipantView> others = room.participants().stream()
                .filter(p -> !p.id().equals(participant.id()))
                .map(p -> new ParticipantView(p.id(), p.name()))
                .toList();

        sendQuiet(session, WelcomeMessage.of(
                new ParticipantView(participant.id(), participant.name()), others, room.expiresAt(), roomRegistry.remainingMillis(room)));

        broadcastToOthers(room, participant.id(), JoinedMessage.of(participant.id(), participant.name()));
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) throws Exception {
        String participantId = (String) session.getAttributes().get(ATTR_PARTICIPANT_ID);
        if (participantId == null) {
            return;
        }
        JsonNode node = objectMapper.readTree(message.getPayload());
        String type = node.path("type").asString("");
        switch (type) {
            case "pong" -> sessionRegistry.markPong(participantId);
            case "text" -> handleText(session, participantId, node);
            case "file-start" -> handleFileStart(session, participantId, node);
            case "file-end" -> handleFileEnd(session, participantId, node);
            case "file-received" -> handleFileReceived(session, participantId, node);
            case "end-room" -> handleEndRoom(session, participantId, node);
            default -> {
                // Unknown type — ignore.
            }
        }
    }

    @Override
    protected void handleBinaryMessage(WebSocketSession session, BinaryMessage message) throws Exception {
        String participantId = (String) session.getAttributes().get(ATTR_PARTICIPANT_ID);
        if (participantId == null) {
            return;
        }
        handleFileChunk(session, participantId, message.getPayload());
    }

    private void handleText(WebSocketSession session, String participantId, JsonNode node) {
        String text = node.path("text").asString("");
        if (text.isBlank()) {
            return;
        }
        Room room = activeRoomOrNull(session);
        if (room == null) {
            return;
        }

        if (!textRateLimiter.tryAcquire(participantId)) {
            sendQuiet(session, ErrorMessage.of("RATE_LIMITED", "Too many messages — slow down"));
            return;
        }
        if (!room.tryIncrementItemCount(maxItemsPerRoom)) {
            sendQuiet(session, ErrorMessage.of("ROOM_ITEM_LIMIT", "This room has reached its item limit"));
            return;
        }

        Participant sender = findParticipant(room, participantId);
        if (sender == null) {
            return;
        }
        OutgoingTextMessage outgoing = OutgoingTextMessage.of(
                new ParticipantView(sender.id(), sender.name()), UUID.randomUUID().toString(), text);
        broadcastToOthers(room, participantId, outgoing);
    }

    private void handleFileStart(WebSocketSession session, String participantId, JsonNode node) {
        String transferId = node.path("transferId").asString("");
        String name = node.path("name").asString("");
        long declaredSize = node.path("size").asLong(-1);
        if (transferId.isBlank() || name.isBlank() || declaredSize < 0) {
            return;
        }

        Room room = activeRoomOrNull(session);
        if (room == null) {
            return;
        }

        if (declaredSize > maxFileSizeBytes) {
            rejectFile(session, transferId, "FILE_TOO_LARGE", tooLargeMessage());
            return;
        }
        if (blockedExtensions.isBlocked(name)) {
            rejectFile(session, transferId, "TYPE_BLOCKED", "This file type isn't allowed");
            return;
        }
        if (fileTransferRegistry.hasActiveUpload(participantId)) {
            rejectFile(session, transferId, "UPLOAD_IN_PROGRESS", "Finish your current upload first");
            return;
        }
        // "to" narrows a retry to the people who missed the file; without it, everyone else gets it.
        Set<String> recipients = room.participants().stream()
                .map(Participant::id)
                .filter(id -> !id.equals(participantId))
                .collect(Collectors.toSet());
        JsonNode to = node.path("to");
        if (to.isArray()) {
            recipients.retainAll(to.valueStream().map(id -> id.asString("")).collect(Collectors.toSet()));
            if (recipients.isEmpty()) {
                rejectFile(session, transferId, "NO_RECIPIENTS", "No one is left to send this to");
                return;
            }
        }
        if (!room.tryReserveBytes(declaredSize, maxRoomBytes)) {
            rejectFile(session, transferId, "ROOM_BYTES_LIMIT", "This room has shared as much as it can");
            return;
        }
        if (!uploadRateLimiter.tryAcquire(room.code())) {
            room.releaseBytes(declaredSize);
            rejectFile(session, transferId, "RATE_LIMITED", "Too many uploads in this room — slow down");
            return;
        }
        if (!room.tryIncrementItemCount(maxItemsPerRoom)) {
            room.releaseBytes(declaredSize);
            rejectFile(session, transferId, "ROOM_ITEM_LIMIT", "This room has reached its item limit");
            return;
        }

        Participant sender = findParticipant(room, participantId);
        String mime = node.path("mime").asString("");
        FileTransfer transfer = new FileTransfer(
                transferId, room.code(), participantId, name, mime, declaredSize, recipients);
        if (sender == null || !room.claimDelivery(transferId, participantId, recipients)
                || !fileTransferRegistry.start(transfer)) {
            room.releaseBytes(declaredSize);
            room.releaseItem();
            if (sender != null) {
                rejectFile(session, transferId, "TRANSFER_ID_IN_USE", "That transfer id is already in use");
            }
            return;
        }

        sendQuiet(session, FileAcceptedMessage.of(transferId));
        sendToRecipients(room, transfer, FileStartMessage.of(
                new ParticipantView(sender.id(), sender.name()), transferId, name, mime, declaredSize));
    }

    private String tooLargeMessage() {
        return "File exceeds the " + (maxFileSizeBytes / (1024 * 1024)) + " MB limit";
    }

    private void rejectFile(WebSocketSession session, String transferId, String code, String message) {
        sendQuiet(session, ErrorMessage.forTransfer(transferId, code, message));
    }

    private void handleFileChunk(WebSocketSession session, String participantId, ByteBuffer raw) {
        ChunkFrame frame;
        try {
            frame = ChunkFrame.decode(raw);
        } catch (RuntimeException e) {
            return; // malformed frame — drop silently, no state to clean up
        }

        Optional<FileTransfer> transferOpt = fileTransferRegistry.find(frame.transferId());
        if (transferOpt.isEmpty()) {
            return;
        }
        FileTransfer transfer = transferOpt.get();
        if (!transfer.senderId().equals(participantId)) {
            return; // not this connection's transfer
        }
        if (!transfer.acceptSequence(frame.sequence())) {
            abortTransfer(session, transfer, "FILE_TRANSFER_CORRUPT", "Chunk sequence out of order");
            return;
        }

        long totalAfterThisChunk = transfer.addBytes(frame.payload());
        if (totalAfterThisChunk > transfer.declaredSize() || totalAfterThisChunk > maxFileSizeBytes) {
            abortTransfer(session, transfer, "FILE_TOO_LARGE", tooLargeMessage());
            return;
        }

        if (transfer.isFirstChunk()) {
            String sniffed = mimeSniffer.detect(frame.payload());
            if (mimeSniffer.isDangerous(sniffed)) {
                abortTransfer(session, transfer, "TYPE_BLOCKED", "This file type isn't allowed");
                return;
            }
        }

        roomRegistry.findActiveRoom(transfer.roomCode())
                .ifPresent(room -> relayChunk(room, transfer, frame));
    }

    private void handleFileEnd(WebSocketSession session, String participantId, JsonNode node) {
        String transferId = node.path("transferId").asString("");
        Optional<FileTransfer> transferOpt = fileTransferRegistry.find(transferId);
        if (transferOpt.isEmpty()) {
            return;
        }
        FileTransfer transfer = transferOpt.get();
        if (!transfer.senderId().equals(participantId)) {
            return;
        }
        fileTransferRegistry.remove(transferId);

        roomRegistry.findActiveRoom(transfer.roomCode()).ifPresent(room -> {
            Participant sender = findParticipant(room, participantId);
            if (sender != null) {
                auditLog.fileRelayed(room.code(), ipHasher.hash(sender.ip()),
                        transfer.digestHex(), transfer.bytesReceived(), transfer.mime());
                // Before the file-end goes out, so the uploader always hears this ahead of any receipt.
                sendQuiet(session, FileRelayedMessage.of(transferId, room.participants().stream()
                        .filter(p -> transfer.recipientIds().contains(p.id()))
                        .map(p -> new ParticipantView(p.id(), p.name()))
                        .toList()));
                sendToRecipients(room, transfer,
                        FileEndMessage.of(new ParticipantView(sender.id(), sender.name()), transferId));
            }
        });
    }

    /** Forwards a recipient's "got it" (or "it arrived broken") to whoever sent the file. */
    private void handleFileReceived(WebSocketSession session, String participantId, JsonNode node) {
        String transferId = node.path("transferId").asString("");
        Room room = activeRoomOrNull(session);
        if (room == null || fileTransferRegistry.find(transferId).isPresent()) {
            return;
        }
        Participant recipient = findParticipant(room, participantId);
        if (recipient == null) {
            return;
        }
        room.takeReceipt(transferId, participantId)
                .flatMap(sessionRegistry::find)
                .ifPresent(sender -> sendQuiet(sender, FileReceiptMessage.of(transferId,
                        new ParticipantView(recipient.id(), recipient.name()), node.path("ok").asBoolean(false))));
    }

    /**
     * The host ends the room for everyone: only a connection presenting the
     * room's host token may do this. Everyone else is told who ended it, then
     * every connection is closed and the room is removed, so later joins get
     * ROOM_NOT_FOUND.
     */
    private void handleEndRoom(WebSocketSession session, String participantId, JsonNode node) {
        Room room = activeRoomOrNull(session);
        if (room == null) {
            return;
        }
        if (!room.isHostToken(node.path("hostToken").asString(""))) {
            sendQuiet(session, ErrorMessage.of("NOT_HOST", "Only the person who created this room can end it"));
            return;
        }
        Participant host = findParticipant(room, participantId);
        String by = host != null ? host.name() : "The host";
        roomRegistry.end(room.code());
        for (Participant participant : room.participants()) {
            sessionRegistry.find(participant.id()).ifPresent(other -> {
                if (!participant.id().equals(participantId)) {
                    sendQuiet(other, RoomEndedMessage.of(by));
                }
                closeQuiet(other);
            });
        }
    }

    /** Drops the transfer and tells the uploader why — peers just see the transfer stop. */
    private void abortTransfer(WebSocketSession session, FileTransfer transfer, String code, String message) {
        fileTransferRegistry.remove(transfer.transferId());
        sendQuiet(session, ErrorMessage.forTransfer(transfer.transferId(), code, message));
        notifyAborted(transfer);
    }

    /** Tells the other participants to discard the half-received file. */
    private void notifyAborted(FileTransfer transfer) {
        roomRegistry.findActiveRoom(transfer.roomCode()).ifPresent(room ->
                sendToRecipients(room, transfer, FileAbortedMessage.of(transfer.transferId())));
    }

    private Room activeRoomOrNull(WebSocketSession session) {
        String roomCode = (String) session.getAttributes().get(RoomCodeHandshakeInterceptor.ATTR_ROOM_CODE);
        return roomRegistry.findActiveRoom(roomCode).orElse(null);
    }

    private Participant findParticipant(Room room, String participantId) {
        return room.participants().stream()
                .filter(p -> p.id().equals(participantId))
                .findFirst()
                .orElse(null);
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) throws Exception {
        String roomCode = (String) session.getAttributes().get(RoomCodeHandshakeInterceptor.ATTR_ROOM_CODE);
        String participantId = (String) session.getAttributes().get(ATTR_PARTICIPANT_ID);
        if (roomCode == null || participantId == null) {
            return;
        }
        // A sender that vanishes mid-file would otherwise leave receivers holding a partial file forever.
        fileTransferRegistry.removeAllFrom(participantId).forEach(this::notifyAborted);
        if (status.getCode() == CloseStatus.NORMAL.getCode() && "leave".equals(status.getReason())) {
            roomRegistry.leave(roomCode, participantId);
        } else {
            roomRegistry.drop(roomCode, participantId);
        }
        sessionRegistry.unregister(participantId);
        textRateLimiter.clear(participantId);
        roomRegistry.findActiveRoom(roomCode)
                .ifPresent(room -> broadcastToOthers(room, participantId, LeftMessage.of(participantId)));
    }

    private void broadcastToOthers(Room room, String excludeParticipantId, Object message) {
        for (Participant participant : room.participants()) {
            if (participant.id().equals(excludeParticipantId)) {
                continue;
            }
            sessionRegistry.find(participant.id()).ifPresent(session -> sendQuiet(session, message));
        }
    }

    private void sendToRecipients(Room room, FileTransfer transfer, Object message) {
        for (Participant participant : room.participants()) {
            if (transfer.recipientIds().contains(participant.id())) {
                sessionRegistry.find(participant.id()).ifPresent(session -> sendQuiet(session, message));
            }
        }
    }

    private void relayChunk(Room room, FileTransfer transfer, ChunkFrame frame) {
        for (Participant participant : room.participants()) {
            if (!transfer.recipientIds().contains(participant.id())) {
                continue;
            }
            sessionRegistry.find(participant.id()).ifPresent(session -> {
                awaitCapacity(session);
                sendBinaryQuiet(session, frame);
            });
        }
    }

    /**
     * Resolves the serialized wrapper for a connection. Sessions Spring hands to
     * the callbacks are the raw ones; sessions pulled from the registry are
     * already wrapped and pass through unchanged.
     */
    private WebSocketSession outbound(WebSocketSession session) {
        if (session.getAttributes().get(ATTR_OUTBOUND) instanceof WebSocketSession wrapped) {
            return wrapped;
        }
        return session;
    }

    /**
     * Backpressure: if a receiver's queue is backed up, hold the sender's read
     * loop here. That stops us reading from the sender's socket, so TCP and then
     * the browser's bufferedAmount push back on the sender. Without it a fast
     * uploader and a slow phone would grow the queue until the hard limit
     * dropped the phone.
     */
    private void awaitCapacity(WebSocketSession target) {
        if (!(target instanceof ConcurrentWebSocketSessionDecorator decorator)) {
            return;
        }
        long deadline = System.nanoTime() + BACKPRESSURE_MAX_WAIT_NANOS;
        while (decorator.getBufferSize() > sendSoftLimitBytes && System.nanoTime() < deadline) {
            LockSupport.parkNanos(BACKPRESSURE_POLL_NANOS);
        }
    }

    private void sendQuiet(WebSocketSession session, Object message) {
        try {
            outbound(session).sendMessage(new TextMessage(objectMapper.writeValueAsString(message)));
        } catch (IOException | RuntimeException e) {
            // Best-effort: a broken pipe, or a receiver the wrapper cut off for
            // falling too far behind, just means that peer is already gone.
        }
    }

    private void closeQuiet(WebSocketSession session) {
        try {
            outbound(session).close(CloseStatus.NORMAL);
        } catch (IOException | RuntimeException e) {
            // Already gone.
        }
    }

    private void sendBinaryQuiet(WebSocketSession session, ChunkFrame frame) {
        try {
            outbound(session).sendMessage(new BinaryMessage(frame.encode()));
        } catch (IOException | RuntimeException e) {
            // Best-effort: a broken pipe here just means the peer is already gone.
        }
    }

    private String clientIp(WebSocketSession session) {
        // Set by RoomCodeHandshakeInterceptor via ClientIpResolver (Fly-aware).
        if (session.getAttributes().get(RoomCodeHandshakeInterceptor.ATTR_CLIENT_IP) instanceof String ip) {
            return ip;
        }
        InetSocketAddress address = session.getRemoteAddress();
        return address != null ? address.getAddress().getHostAddress() : "unknown";
    }
}
