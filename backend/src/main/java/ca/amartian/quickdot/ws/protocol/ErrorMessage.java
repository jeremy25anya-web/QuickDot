package ca.amartian.quickdot.ws.protocol;

/**
 * {@code transferId} is set when the error belongs to one specific file
 * transfer, so the uploader can fail just that file instead of guessing which
 * one the server meant. It is null for everything else.
 */
public record ErrorMessage(String type, String code, String message, String transferId) {
    public static ErrorMessage of(String code, String message) {
        return new ErrorMessage("error", code, message, null);
    }

    public static ErrorMessage forTransfer(String transferId, String code, String message) {
        return new ErrorMessage("error", code, message, transferId);
    }
}
