package ca.amartian.quickdot.ws;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import ca.amartian.quickdot.audit.AuditLog;
import ca.amartian.quickdot.audit.IpHasher;
import ca.amartian.quickdot.relay.BlockedExtensions;
import ca.amartian.quickdot.relay.ChunkFrame;
import ca.amartian.quickdot.relay.FileTransferRegistry;
import ca.amartian.quickdot.relay.MimeSniffer;
import ca.amartian.quickdot.relay.TextRateLimiter;
import ca.amartian.quickdot.relay.UploadRateLimiter;
import ca.amartian.quickdot.room.Room;
import ca.amartian.quickdot.room.RoomCodeGenerator;
import ca.amartian.quickdot.room.RoomRegistry;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import tools.jackson.databind.ObjectMapper;

class QuickDotWebSocketHandlerTest {

    private static final Clock CLOCK = Clock.fixed(Instant.parse("2026-01-01T00:00:00Z"), ZoneId.of("UTC"));
    private static final String BLOCKED_EXTENSIONS_CSV =
            "exe,bat,cmd,com,msi,scr,ps1,sh,bash,vbs,vbe,jar,apk,deb,dmg,pkg,app,gadget,cpl,msc,wsf,hta,reg";

    private RoomRegistry roomRegistry;
    private SessionRegistry sessionRegistry;
    private QuickDotWebSocketHandler handler;

    @BeforeEach
    void setUp() {
        roomRegistry = new RoomRegistry(new RoomCodeGenerator(), CLOCK, 30, 30, 8);
        sessionRegistry = new SessionRegistry(CLOCK);
        handler = newHandler(roomRegistry, sessionRegistry, new TextRateLimiter(CLOCK, 30, 10),
                new UploadRateLimiter(CLOCK, 10, 60), new FileTransferRegistry(), 200, 26_214_400L);
    }

    private QuickDotWebSocketHandler newHandler(RoomRegistry roomRegistry, SessionRegistry sessionRegistry,
            TextRateLimiter textRateLimiter, UploadRateLimiter uploadRateLimiter,
            FileTransferRegistry fileTransferRegistry, int maxItemsPerRoom, long maxFileSizeBytes) {
        return new QuickDotWebSocketHandler(roomRegistry, new FunNameGenerator(), sessionRegistry, textRateLimiter,
                uploadRateLimiter, fileTransferRegistry, new BlockedExtensions(BLOCKED_EXTENSIONS_CSV),
                new MimeSniffer(), new ObjectMapper(), new AuditLog(), new IpHasher("test-salt"),
                maxItemsPerRoom, maxFileSizeBytes, 1_073_741_824L, 15_000, 8_388_608, 2_097_152);
    }

    private QuickDotWebSocketHandler newHandlerWithRoomBudget(long maxRoomBytes) {
        return new QuickDotWebSocketHandler(roomRegistry, new FunNameGenerator(), sessionRegistry,
                new TextRateLimiter(CLOCK, 30, 10), new UploadRateLimiter(CLOCK, 10, 60), new FileTransferRegistry(),
                new BlockedExtensions(BLOCKED_EXTENSIONS_CSV), new MimeSniffer(), new ObjectMapper(), new AuditLog(),
                new IpHasher("test-salt"), 200, 104_857_600L, maxRoomBytes, 15_000, 8_388_608, 2_097_152);
    }

    private WebSocketSession mockSession(String roomCode) {
        WebSocketSession session = mock(WebSocketSession.class);
        Map<String, Object> attributes = new HashMap<>();
        attributes.put(RoomCodeHandshakeInterceptor.ATTR_ROOM_CODE, roomCode);
        when(session.getAttributes()).thenReturn(attributes);
        when(session.getRemoteAddress()).thenReturn(new InetSocketAddress("203.0.113.5", 12345));
        when(session.isOpen()).thenReturn(true);
        return session;
    }

    private String fileStartJson(String transferId, String name, long size) {
        return "{\"type\":\"file-start\",\"transferId\":\"" + transferId + "\",\"name\":\"" + name
                + "\",\"mime\":\"application/octet-stream\",\"size\":" + size + "}";
    }

    @Test
    void joiningSendsWelcomeWithSelfAndNoOtherParticipants() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession session = mockSession(room.code());

        handler.afterConnectionEstablished(session);

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(session).sendMessage(captor.capture());
        String payload = captor.getValue().getPayload();
        assertThat(payload).contains("\"type\":\"welcome\"");
        assertThat(payload).contains("\"remainingMs\":1800000");
        assertThat(payload).contains("\"participants\":[]");
        assertThat(room.participantCount()).isEqualTo(1);
    }

    @Test
    void secondJoinerBroadcastsJoinedToFirst() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession first = mockSession(room.code());
        handler.afterConnectionEstablished(first);
        clearInvocations(first);

        WebSocketSession second = mockSession(room.code());
        handler.afterConnectionEstablished(second);

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(first).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("\"type\":\"joined\"");
    }

    @Test
    void unknownRoomSendsErrorAndCloses() throws Exception {
        WebSocketSession session = mockSession("ZZZZZZ");

        handler.afterConnectionEstablished(session);

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(session).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("ROOM_NOT_FOUND");
        verify(session).close(CloseStatus.NORMAL);
    }

    @Test
    void disconnectRemovesParticipantAndBroadcastsLeft() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession first = mockSession(room.code());
        handler.afterConnectionEstablished(first);
        WebSocketSession second = mockSession(room.code());
        handler.afterConnectionEstablished(second);
        clearInvocations(first, second);

        handler.afterConnectionClosed(second, CloseStatus.NORMAL);

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(first).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("\"type\":\"left\"");
        assertThat(room.participantCount()).isEqualTo(1);
    }

    @Test
    void pongMessageMarksSessionFresh() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession session = mockSession(room.code());
        handler.afterConnectionEstablished(session);
        String participantId = room.participants().iterator().next().id();

        handler.handleTextMessage(session, new TextMessage("{\"type\":\"pong\"}"));

        assertThat(sessionRegistry.isStale(participantId, Duration.ZERO)).isFalse();
    }

    @Test
    void textIsRelayedToOthersNotBackToSender() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        WebSocketSession other = mockSession(room.code());
        handler.afterConnectionEstablished(other);
        clearInvocations(sender, other);

        handler.handleTextMessage(sender, new TextMessage("{\"type\":\"text\",\"text\":\"hello\"}"));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(other).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("\"type\":\"text\"").contains("hello");
        verify(sender, never()).sendMessage(any());
    }

    @Test
    void textOverRateLimitSendsErrorToSender() throws Exception {
        RoomRegistry limitedRoomRegistry = new RoomRegistry(new RoomCodeGenerator(), CLOCK, 30, 30, 8);
        QuickDotWebSocketHandler limitedHandler = newHandler(limitedRoomRegistry, new SessionRegistry(CLOCK),
                new TextRateLimiter(CLOCK, 1, 10), new UploadRateLimiter(CLOCK, 10, 60),
                new FileTransferRegistry(), 200, 26_214_400L);
        Room room = limitedRoomRegistry.createRoom();
        WebSocketSession session = mockSession(room.code());
        limitedHandler.afterConnectionEstablished(session);
        clearInvocations(session);

        limitedHandler.handleTextMessage(session, new TextMessage("{\"type\":\"text\",\"text\":\"one\"}"));
        limitedHandler.handleTextMessage(session, new TextMessage("{\"type\":\"text\",\"text\":\"two\"}"));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(session).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("RATE_LIMITED");
    }

    @Test
    void textOverRoomItemCapSendsError() throws Exception {
        RoomRegistry cappedRoomRegistry = new RoomRegistry(new RoomCodeGenerator(), CLOCK, 30, 30, 8);
        QuickDotWebSocketHandler cappedHandler = newHandler(cappedRoomRegistry, new SessionRegistry(CLOCK),
                new TextRateLimiter(CLOCK, 30, 10), new UploadRateLimiter(CLOCK, 10, 60),
                new FileTransferRegistry(), 1, 26_214_400L);
        Room room = cappedRoomRegistry.createRoom();
        WebSocketSession session = mockSession(room.code());
        cappedHandler.afterConnectionEstablished(session);
        clearInvocations(session);

        cappedHandler.handleTextMessage(session, new TextMessage("{\"type\":\"text\",\"text\":\"one\"}"));
        cappedHandler.handleTextMessage(session, new TextMessage("{\"type\":\"text\",\"text\":\"two\"}"));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(session).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("ROOM_ITEM_LIMIT");
    }

    @Test
    void fileStartRelaysToOthersWithFrom() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        WebSocketSession other = mockSession(room.code());
        handler.afterConnectionEstablished(other);
        clearInvocations(sender, other);

        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "photo.png", 1000)));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(other).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("\"type\":\"file-start\"").contains("photo.png");

        // The uploader is told the transfer was accepted, and only that.
        ArgumentCaptor<TextMessage> senderCaptor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(senderCaptor.capture());
        assertThat(senderCaptor.getValue().getPayload())
                .contains("\"type\":\"file-accepted\"").contains("\"transferId\":\"t1\"");
    }

    @Test
    void fileStartOverSizeLimitSendsError() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        clearInvocations(sender);

        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "big.png", 26_214_401L)));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("FILE_TOO_LARGE");
    }

    @Test
    void fileStartBlockedExtensionSendsError() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        clearInvocations(sender);

        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "virus.exe", 1000)));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("TYPE_BLOCKED");
    }

    @Test
    void secondConcurrentUploadFromSameConnectionIsRejected() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "one.png", 1000)));
        clearInvocations(sender);

        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t2", "two.png", 1000)));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("UPLOAD_IN_PROGRESS");
    }

    @Test
    void uploadFloodOverRoomRateLimitSendsError() throws Exception {
        RoomRegistry limitedRoomRegistry = new RoomRegistry(new RoomCodeGenerator(), CLOCK, 30, 30, 8);
        QuickDotWebSocketHandler limitedHandler = newHandler(limitedRoomRegistry, new SessionRegistry(CLOCK),
                new TextRateLimiter(CLOCK, 30, 10), new UploadRateLimiter(CLOCK, 1, 60),
                new FileTransferRegistry(), 200, 26_214_400L);
        Room room = limitedRoomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        limitedHandler.afterConnectionEstablished(sender);
        limitedHandler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "one.png", 1000)));
        limitedHandler.handleTextMessage(sender, new TextMessage("{\"type\":\"file-end\",\"transferId\":\"t1\"}"));
        clearInvocations(sender);

        limitedHandler.handleTextMessage(sender, new TextMessage(fileStartJson("t2", "two.png", 1000)));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("RATE_LIMITED");
    }

    @Test
    void fileChunkIsRelayedAsBinaryToOthers() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        WebSocketSession other = mockSession(room.code());
        handler.afterConnectionEstablished(other);
        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "note.txt", 5)));
        clearInvocations(sender, other);

        byte[] payload = "hello".getBytes(StandardCharsets.UTF_8);
        handler.handleBinaryMessage(sender, new BinaryMessage(new ChunkFrame("t1", 0, payload).encode()));

        ArgumentCaptor<BinaryMessage> captor = ArgumentCaptor.forClass(BinaryMessage.class);
        verify(other).sendMessage(captor.capture());
        ChunkFrame relayed = ChunkFrame.decode(captor.getValue().getPayload());
        assertThat(relayed.transferId()).isEqualTo("t1");
        assertThat(relayed.payload()).isEqualTo(payload);
        verify(sender, never()).sendMessage(any());
    }

    @Test
    void fileChunkExceedingDeclaredSizeAbortsTransfer() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "note.txt", 3)));
        clearInvocations(sender);

        byte[] payload = "toolong".getBytes(StandardCharsets.UTF_8);
        handler.handleBinaryMessage(sender, new BinaryMessage(new ChunkFrame("t1", 0, payload).encode()));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("FILE_TOO_LARGE");
    }

    @Test
    void fileChunkWithExecutableMagicBytesIsBlocked() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        WebSocketSession other = mockSession(room.code());
        handler.afterConnectionEstablished(other);
        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "totally-safe.png", 1000)));
        clearInvocations(sender, other);

        byte[] mzHeader = new byte[64];
        mzHeader[0] = 'M';
        mzHeader[1] = 'Z';
        handler.handleBinaryMessage(sender, new BinaryMessage(new ChunkFrame("t1", 0, mzHeader).encode()));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("TYPE_BLOCKED").contains("\"transferId\":\"t1\"");

        // Peers never see the blocked bytes; they're just told to drop the transfer.
        verify(other, never()).sendMessage(any(BinaryMessage.class));
        ArgumentCaptor<TextMessage> peerCaptor = ArgumentCaptor.forClass(TextMessage.class);
        verify(other).sendMessage(peerCaptor.capture());
        assertThat(peerCaptor.getValue().getPayload()).contains("\"type\":\"file-aborted\"");
    }

    @Test
    void fileEndRelaysToOthersAndFreesUploadSlot() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        WebSocketSession other = mockSession(room.code());
        handler.afterConnectionEstablished(other);
        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "note.txt", 5)));
        clearInvocations(sender, other);

        handler.handleTextMessage(sender, new TextMessage("{\"type\":\"file-end\",\"transferId\":\"t1\"}"));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(other).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("\"type\":\"file-end\"");

        // Upload slot freed — a new upload from the same connection is now allowed.
        clearInvocations(sender);
        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t2", "note2.txt", 5)));
        ArgumentCaptor<TextMessage> secondCaptor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(secondCaptor.capture());
        assertThat(secondCaptor.getValue().getPayload()).contains("file-accepted").doesNotContain("\"type\":\"error\"");
    }

    private java.util.List<String> textsTo(WebSocketSession session) throws Exception {
        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(session, org.mockito.Mockito.atLeast(0)).sendMessage(captor.capture());
        return captor.getAllValues().stream().map(TextMessage::getPayload).toList();
    }

    private String idOf(WebSocketSession session) {
        return (String) session.getAttributes().get(QuickDotWebSocketHandler.ATTR_PARTICIPANT_ID);
    }

    private WebSocketSession joined(Room room) throws Exception {
        WebSocketSession session = mockSession(room.code());
        handler.afterConnectionEstablished(session);
        return session;
    }

    private void sendWholeFile(WebSocketSession sender, String startJson, String transferId) throws Exception {
        handler.handleTextMessage(sender, new TextMessage(startJson));
        handler.handleTextMessage(sender, new TextMessage("{\"type\":\"file-end\",\"transferId\":\"" + transferId + "\"}"));
    }

    private void receipt(WebSocketSession from, String transferId, boolean ok) throws Exception {
        handler.handleTextMessage(from, new TextMessage(
                "{\"type\":\"file-received\",\"transferId\":\"" + transferId + "\",\"ok\":" + ok + "}"));
    }

    @Test
    void receiptReachesOnlyTheUploaderAndOnlyOnce() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = joined(room);
        WebSocketSession receiver = joined(room);
        WebSocketSession bystander = joined(room);
        sendWholeFile(sender, fileStartJson("t1", "a.pdf", 5), "t1");
        assertThat(textsTo(sender)).anyMatch(m -> m.contains("file-relayed") && m.contains(idOf(receiver)));
        clearInvocations(sender, receiver, bystander);

        receipt(receiver, "t1", true);
        receipt(receiver, "t1", true);

        assertThat(textsTo(sender)).singleElement().asString()
                .contains("file-receipt").contains(idOf(receiver)).contains("\"ok\":true");
        assertThat(textsTo(bystander)).isEmpty();
    }

    @Test
    void receiptsFromNonRecipientsAreIgnored() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = joined(room);
        joined(room);
        sendWholeFile(sender, fileStartJson("t1", "a.pdf", 5), "t1");
        WebSocketSession late = joined(room);
        clearInvocations(sender);

        receipt(late, "t1", true);
        receipt(sender, "t1", true);

        assertThat(textsTo(sender)).isEmpty();
    }

    @Test
    void retryGoesOnlyToTheNamedRecipient() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = joined(room);
        WebSocketSession missed = joined(room);
        WebSocketSession fine = joined(room);
        sendWholeFile(sender, fileStartJson("t1", "a.pdf", 5), "t1");
        clearInvocations(sender, missed, fine);

        String retry = fileStartJson("t1", "a.pdf", 5).replace("}", ",\"to\":[\"" + idOf(missed) + "\"]}");
        sendWholeFile(sender, retry, "t1");

        assertThat(textsTo(missed)).anyMatch(m -> m.contains("file-start")).anyMatch(m -> m.contains("file-end"));
        assertThat(textsTo(fine)).isEmpty();
    }

    @Test
    void anotherParticipantCannotReuseSomeoneElsesTransferId() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = joined(room);
        WebSocketSession intruder = joined(room);
        WebSocketSession receiver = joined(room);
        sendWholeFile(sender, fileStartJson("t1", "a.pdf", 5), "t1");
        clearInvocations(intruder, receiver);

        handler.handleTextMessage(intruder, new TextMessage(fileStartJson("t1", "evil.pdf", 5)));

        assertThat(textsTo(intruder)).anyMatch(m -> m.contains("TRANSFER_ID_IN_USE"));
        assertThat(textsTo(receiver)).isEmpty();
    }

    @Test
    void rejectedFileStartNamesTheTransferSoTheUploaderCanFailJustThatFile() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        clearInvocations(sender);

        handler.handleTextMessage(sender, new TextMessage(fileStartJson("album-7", "virus.exe", 10)));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("TYPE_BLOCKED").contains("\"transferId\":\"album-7\"");
    }

    @Test
    void fileUpToOneHundredMegabytesIsAccepted() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        QuickDotWebSocketHandler h = newHandler(roomRegistry, sessionRegistry, new TextRateLimiter(CLOCK, 30, 10),
                new UploadRateLimiter(CLOCK, 10, 60), new FileTransferRegistry(), 200, 104_857_600L);
        h.afterConnectionEstablished(sender);
        clearInvocations(sender);

        h.handleTextMessage(sender, new TextMessage(fileStartJson("big", "album.zip", 104_857_600L)));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("file-accepted");
    }

    @Test
    void roomByteBudgetStopsARoomFromRelayingWithoutLimit() throws Exception {
        QuickDotWebSocketHandler budgeted = newHandlerWithRoomBudget(2_500);
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        budgeted.afterConnectionEstablished(sender);

        budgeted.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "a.txt", 1_000)));
        budgeted.handleTextMessage(sender, new TextMessage("{\"type\":\"file-end\",\"transferId\":\"t1\"}"));
        budgeted.handleTextMessage(sender, new TextMessage(fileStartJson("t2", "b.txt", 1_000)));
        budgeted.handleTextMessage(sender, new TextMessage("{\"type\":\"file-end\",\"transferId\":\"t2\"}"));
        clearInvocations(sender);

        budgeted.handleTextMessage(sender, new TextMessage(fileStartJson("t3", "c.txt", 1_000)));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(sender).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("ROOM_BYTES_LIMIT").contains("\"transferId\":\"t3\"");
    }

    @Test
    void refusedFileGivesItsRoomBudgetAndItemSlotBack() throws Exception {
        QuickDotWebSocketHandler budgeted = newHandlerWithRoomBudget(1_000);
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        budgeted.afterConnectionEstablished(sender);

        budgeted.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "a.txt", 600)));
        // Same connection, upload already in progress -> rejected before any reservation is kept.
        budgeted.handleTextMessage(sender, new TextMessage(fileStartJson("t2", "b.txt", 600)));

        assertThat(room.bytesReserved()).isEqualTo(600);
        assertThat(room.itemCount()).isEqualTo(1);
    }

    @Test
    void senderDisconnectingMidFileTellsPeersToDropThePartialFile() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);
        WebSocketSession other = mockSession(room.code());
        handler.afterConnectionEstablished(other);
        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "song.mp3", 5_000)));
        clearInvocations(other);

        handler.afterConnectionClosed(sender, CloseStatus.GOING_AWAY);

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(other, org.mockito.Mockito.atLeastOnce()).sendMessage(captor.capture());
        assertThat(captor.getAllValues()).anySatisfy(m ->
                assertThat(m.getPayload()).contains("\"type\":\"file-aborted\"").contains("\"transferId\":\"t1\""));
    }

    /**
     * The production bug: the 20s ping and a file relay hit the same socket from
     * different threads and Tomcat threw IllegalStateException / emitted a
     * mangled frame. A session that fails if two writes ever overlap proves
     * every send now goes through the serializing wrapper.
     */
    @Test
    void pingsAndFileRelayNeverWriteToOneSocketConcurrently() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession sender = mockSession(room.code());
        handler.afterConnectionEstablished(sender);

        WebSocketSession receiver = mockSession(room.code());
        java.util.concurrent.atomic.AtomicInteger writersInside = new java.util.concurrent.atomic.AtomicInteger();
        java.util.concurrent.atomic.AtomicInteger overlaps = new java.util.concurrent.atomic.AtomicInteger();
        org.mockito.Mockito.doAnswer(invocation -> {
            if (writersInside.incrementAndGet() > 1) {
                overlaps.incrementAndGet();
            }
            try {
                Thread.sleep(1);
            } finally {
                writersInside.decrementAndGet();
            }
            return null;
        }).when(receiver).sendMessage(any());
        handler.afterConnectionEstablished(receiver);

        handler.handleTextMessage(sender, new TextMessage(fileStartJson("t1", "big.bin", 5_000_000)));
        KeepAliveScheduler keepAlive = new KeepAliveScheduler(sessionRegistry, new ObjectMapper(), 20);

        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            java.util.concurrent.Future<?> relay = pool.submit(() -> {
                byte[] chunk = new byte[512];
                for (int seq = 0; seq < 150; seq++) {
                    handler.handleBinaryMessage(sender, new BinaryMessage(new ChunkFrame("t1", seq, chunk).encode()));
                }
                return null;
            });
            java.util.concurrent.Future<?> pings = pool.submit(() -> {
                for (int i = 0; i < 150; i++) {
                    keepAlive.pingAll();
                }
            });
            relay.get(30, java.util.concurrent.TimeUnit.SECONDS);
            pings.get(30, java.util.concurrent.TimeUnit.SECONDS);
        } finally {
            pool.shutdownNow();
        }

        assertThat(overlaps.get()).as("overlapping writes to one socket").isZero();
    }

    @Test
    void hostEndingRoomTellsOthersClosesEveryoneAndRemovesRoom() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession host = mockSession(room.code());
        handler.afterConnectionEstablished(host);
        WebSocketSession guest = mockSession(room.code());
        handler.afterConnectionEstablished(guest);
        clearInvocations(host, guest);

        handler.handleTextMessage(host,
                new TextMessage("{\"type\":\"end-room\",\"hostToken\":\"" + room.hostToken() + "\"}"));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(guest).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("\"type\":\"room-ended\"");
        verify(guest).close(CloseStatus.NORMAL);
        verify(host).close(CloseStatus.NORMAL);
        verify(host, never()).sendMessage(any());
        assertThat(roomRegistry.findActiveRoom(room.code())).isEmpty();
    }

    @Test
    void endRoomWithWrongTokenIsRejectedAndRoomStays() throws Exception {
        Room room = roomRegistry.createRoom();
        WebSocketSession guest = mockSession(room.code());
        handler.afterConnectionEstablished(guest);
        WebSocketSession other = mockSession(room.code());
        handler.afterConnectionEstablished(other);
        clearInvocations(guest, other);

        handler.handleTextMessage(guest, new TextMessage("{\"type\":\"end-room\",\"hostToken\":\"guess\"}"));

        ArgumentCaptor<TextMessage> captor = ArgumentCaptor.forClass(TextMessage.class);
        verify(guest).sendMessage(captor.capture());
        assertThat(captor.getValue().getPayload()).contains("NOT_HOST");
        verify(other, never()).sendMessage(any());
        verify(other, never()).close(any());
        assertThat(roomRegistry.findActiveRoom(room.code())).contains(room);
    }
}
