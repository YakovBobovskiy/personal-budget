import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

public final class BudgetServer {
    private static final String COOKIE = "budget_session";
    private static final Duration SESSION_LIFETIME = Duration.ofHours(12);
    private static final int PASSWORD_ITERATIONS = 600_000;
    private static final int BUDGET_LIMIT = 2_000_000;
    private static final String EMPTY_BUDGET = "{\"operations\":[],\"limits\":{},\"goals\":[]}";
    private static final Pattern EMAIL = Pattern.compile("[^\\s@]+@[^\\s@]+\\.[^\\s@]+");
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Base64.Encoder TOKEN_ENCODER = Base64.getUrlEncoder().withoutPadding();
    private static final Map<String, String> STATIC_FILES = Map.of(
        "/", "index.html", "/index.html", "index.html",
        "/app.js", "app.js", "/account.js", "account.js", "/style.css", "style.css",
        "/replica.js", "replica.js", "/sw.js", "sw.js"
    );
    private static final Map<String, String> TYPES = Map.of(
        "index.html", "text/html", "app.js", "text/javascript",
        "account.js", "text/javascript", "style.css", "text/css",
        "replica.js", "text/javascript", "sw.js", "text/javascript"
    );

    private final Path workspace;
    private final Path storage;
    private final int port;
    private final Map<String, Session> sessions = new HashMap<>();
    private int failedAttempts;
    private Instant attemptsReset = Instant.EPOCH;

    private record Session(String accountId, Instant expiresAt) {}
    private record Account(String id, Properties details) {}

    private BudgetServer(Path workspace, Path storage, int port) throws IOException {
        this.workspace = workspace;
        this.storage = storage;
        this.port = port;
        Files.createDirectories(storage);
    }

    public static void main(String[] args) throws IOException {
        Path workspace = Path.of("").toAbsolutePath();
        int port = args.length == 0 ? 18765 : Integer.parseInt(args[0]);
        Path storage = args.length < 2 ? workspace.resolve(".budget-data") : Path.of(args[1]);
        if (!Files.isRegularFile(workspace.resolve("index.html"))) {
            throw new IOException("Запустите сервер из папки «Личный бюджет».");
        }
        BudgetServer application = new BudgetServer(workspace, storage, port);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 32);
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.createContext("/", application::handle);
        server.start();
        System.out.println("Личный бюджет открыт: http://127.0.0.1:" + port + "/");
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            var headers = exchange.getResponseHeaders();
            headers.set("Cache-Control", "no-store");
            headers.set("X-Content-Type-Options", "nosniff");
            headers.set("Referrer-Policy", "no-referrer");
            headers.set("Content-Security-Policy", "default-src 'self'; object-src 'none'; "
                + "base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
            try {
                String host = exchange.getRequestHeaders().getFirst("Host");
                if (!("127.0.0.1:" + port).equals(host) && !("localhost:" + port).equals(host)) {
                    throw new RequestError(403, "Откройте кабинет по локальному адресу.");
                }
                String path = exchange.getRequestURI().getPath();
                if (path.startsWith("/api/")) {
                    api(exchange, path, host);
                } else if (STATIC_FILES.containsKey(path) && "GET".equals(exchange.getRequestMethod())) {
                    String file = STATIC_FILES.get(path);
                    send(exchange, 200, TYPES.get(file), Files.readString(workspace.resolve(file)));
                } else {
                    throw new RequestError(404, "Страница не найдена.");
                }
            } catch (RequestError error) {
                send(exchange, error.status, "text/plain", error.getMessage());
            } catch (IOException | GeneralSecurityException error) {
                System.err.println("Операция сервера не выполнена: " + error.getClass().getSimpleName());
                send(exchange, 500, "text/plain", "Сервер не смог сохранить или прочитать данные. Попробуйте ещё раз.");
            }
        }
    }

    private void api(HttpExchange exchange, String path, String host)
            throws IOException, GeneralSecurityException, RequestError {
        String method = exchange.getRequestMethod();
        if (!"1".equals(exchange.getRequestHeaders().getFirst("X-Budget-Request"))
                || (!"GET".equals(method) && !("http://" + host).equals(exchange.getRequestHeaders().getFirst("Origin")))) {
            throw new RequestError(403, "Запрос отклонён.");
        }
        accountApi(exchange, method, path);
    }

    private synchronized void accountApi(HttpExchange exchange, String method, String path)
            throws IOException, GeneralSecurityException, RequestError {
        switch (method + " " + path) {
            case "POST /api/register" -> authenticate(exchange, true);
            case "POST /api/login" -> authenticate(exchange, false);
            case "POST /api/logout" -> {
                if (exchange.getRequestHeaders().getFirst("X-Budget-Account") != null) requireSession(exchange);
                sessions.remove(sessionToken(exchange));
                setSessionCookie(exchange, "", 0);
                send(exchange, 200, "text/plain", "");
            }
            case "GET /api/session" -> {
                Session session = requireSession(exchange);
                sendProfile(exchange, session, load(session.accountId()));
            }
            case "PUT /api/profile" -> {
                Session session = requireSession(exchange);
                var account = load(session.accountId());
                account.setProperty("name", validName(form(exchange).get("name")));
                save(session.accountId(), account);
                sendProfile(exchange, session, account);
            }
            case "PUT /api/email" -> changeEmail(exchange);
            case "PUT /api/password" -> changePassword(exchange);
            case "GET /api/budget", "PUT /api/budget" -> budget(exchange, method.equals("PUT"));
            default -> throw new RequestError(404, "Раздел API не найден.");
        }
    }

    private void authenticate(HttpExchange exchange, boolean register)
            throws IOException, GeneralSecurityException, RequestError {
        var fields = form(exchange);
        String email = validEmail(fields.get("email"));
        String password = fields.getOrDefault("password", "");
        if (!register) checkAttempts();
        Account account = findAccount(email);
        if (register) {
            if (account != null) throw new RequestError(409, "Аккаунт с таким адресом уже существует.");
            var name = validName(fields.get("name"));
            validatePassword(password);
            var details = new Properties();
            details.setProperty("email", email);
            details.setProperty("name", name);
            setPassword(details, password);
            account = new Account(UUID.randomUUID().toString(), details);
            save(account.id(), details);
        } else {
            boolean verified = password.length() <= 128 && (account != null
                ? verifyPassword(account.details(), password)
                : MessageDigest.isEqual(new byte[32], passwordHash(password, new byte[16])));
            if (account == null || !verified) {
                failedAttempts++;
                throw new RequestError(401, "Неверная почта или пароль.");
            }
        }
        sendProfile(exchange, startSession(exchange, account.id()), account.details());
    }

    private Account findAccount(String email) throws IOException {
        try (var files = Files.list(storage)) {
            var accountIds = files.map(path -> path.getFileName().toString())
                .filter(name -> name.matches("[a-f0-9-]+\\.properties"))
                .map(name -> name.substring(0, name.length() - ".properties".length())).iterator();
            while (accountIds.hasNext()) {
                String id = accountIds.next();
                var details = load(id);
                if (email.equals(details.getProperty("email"))) return new Account(id, details);
            }
        }
        return null;
    }

    private void changeEmail(HttpExchange exchange) throws IOException, GeneralSecurityException, RequestError {
        String id = requireSession(exchange).accountId();
        var fields = form(exchange);
        var account = load(id);
        String email = validEmail(fields.get("email"));
        requireCurrentPassword(account, fields.getOrDefault("currentPassword", ""));
        if (email.equals(account.getProperty("email"))) throw new RequestError(400, "Введите новый адрес почты.");
        if (findAccount(email) != null) throw new RequestError(422, "Этот адрес занят другим аккаунтом.");
        account.setProperty("email", email);
        save(id, account);
        sendProfile(exchange, renewSession(exchange, id), account);
    }

    private void changePassword(HttpExchange exchange) throws IOException, GeneralSecurityException, RequestError {
        String id = requireSession(exchange).accountId();
        var fields = form(exchange);
        var account = load(id);
        String current = fields.getOrDefault("currentPassword", "");
        String password = fields.getOrDefault("password", "");
        validatePassword(password);
        requireCurrentPassword(account, current);
        if (password.equals(current)) throw new RequestError(400, "Введите новый пароль, отличный от текущего.");
        setPassword(account, password);
        save(id, account);
        renewSession(exchange, id);
        send(exchange, 200, "text/plain", "");
    }

    private void requireCurrentPassword(Properties account, String password) throws GeneralSecurityException, RequestError {
        checkAttempts();
        if (password.length() > 128 || !verifyPassword(account, password)) {
            failedAttempts++;
            throw new RequestError(400, "Текущий пароль введён неверно.");
        }
    }

    private Session renewSession(HttpExchange exchange, String accountId) {
        sessions.values().removeIf(session -> session.accountId().equals(accountId));
        return startSession(exchange, accountId);
    }

    private void budget(HttpExchange exchange, boolean write) throws IOException, RequestError {
        String id = requireSession(exchange).accountId();
        var account = load(id);
        long version = Long.parseLong(account.getProperty("version", "0"));
        String document = account.getProperty("budget", EMPTY_BUDGET);
        if (write) {
            if (!tag(version).equals(exchange.getRequestHeaders().getFirst("If-Match"))) {
                throw new RequestError(409, "Бюджет уже изменён в другой вкладке.");
            }
            document = body(exchange, BUDGET_LIMIT);
            if (!document.startsWith("{\"operations\":[") || !document.endsWith("}")) {
                throw new RequestError(400, "Не удалось прочитать данные бюджета.");
            }
            account.setProperty("budget", document);
            account.setProperty("version", Long.toString(++version));
            save(id, account);
        }
        exchange.getResponseHeaders().set("ETag", tag(version));
        send(exchange, 200, "application/json", document);
    }

    private static String tag(long version) {
        return "\"" + version + "\"";
    }

    private void checkAttempts() throws RequestError {
        if (Instant.now().isAfter(attemptsReset)) {
            failedAttempts = 0;
            attemptsReset = Instant.now().plusSeconds(60);
        }
        if (failedAttempts >= 10) throw new RequestError(429, "Слишком много попыток. Попробуйте через минуту.");
    }

    private Session requireSession(HttpExchange exchange) throws RequestError {
        Session session = sessions.get(sessionToken(exchange));
        String expectedAccount = exchange.getRequestHeaders().getFirst("X-Budget-Account");
        if (session == null || !Instant.now().isBefore(session.expiresAt())
                || (expectedAccount != null && !expectedAccount.equals(session.accountId()))) {
            throw new RequestError(401, "Войдите в аккаунт.");
        }
        return session;
    }

    private Session startSession(HttpExchange exchange, String accountId) {
        sessions.remove(sessionToken(exchange));
        Instant now = Instant.now();
        sessions.values().removeIf(session -> !now.isBefore(session.expiresAt()));
        byte[] random = new byte[32];
        RANDOM.nextBytes(random);
        String token = TOKEN_ENCODER.encodeToString(random);
        var session = new Session(accountId, now.plus(SESSION_LIFETIME));
        sessions.put(token, session);
        setSessionCookie(exchange, token, SESSION_LIFETIME.toSeconds());
        return session;
    }

    private static String sessionToken(HttpExchange exchange) {
        for (String cookie : exchange.getRequestHeaders().getOrDefault("Cookie", java.util.List.of())) {
            for (String part : cookie.split(";")) {
                if (part.strip().startsWith(COOKIE + "=")) return part.strip().substring(COOKIE.length() + 1);
            }
        }
        return "";
    }

    private static void setSessionCookie(HttpExchange exchange, String token, long seconds) {
        exchange.getResponseHeaders().set("Set-Cookie",
            COOKIE + "=" + token + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + seconds);
    }

    private Path accountPath(String id) { return storage.resolve(id + ".properties"); }

    private Properties load(String id) throws IOException {
        var properties = new Properties();
        try (var reader = Files.newBufferedReader(accountPath(id))) {
            properties.load(reader);
        }
        return properties;
    }

    private void save(String id, Properties properties) throws IOException {
        Path temp = Files.createTempFile(storage, "account-", ".tmp");
        try {
            try (var writer = Files.newBufferedWriter(temp)) { properties.store(writer, null); }
            Files.move(temp, accountPath(id), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(temp);
        }
    }

    private static byte[] passwordHash(String password, byte[] salt) throws GeneralSecurityException {
        var specification = new PBEKeySpec(password.toCharArray(), salt, PASSWORD_ITERATIONS, 256);
        try {
            return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(specification).getEncoded();
        } finally {
            specification.clearPassword();
        }
    }

    private static void setPassword(Properties account, String password) throws GeneralSecurityException {
        byte[] salt = new byte[16];
        RANDOM.nextBytes(salt);
        account.setProperty("salt", TOKEN_ENCODER.encodeToString(salt));
        account.setProperty("passwordHash", TOKEN_ENCODER.encodeToString(passwordHash(password, salt)));
    }

    private static boolean verifyPassword(Properties account, String password) throws GeneralSecurityException {
        var decoder = Base64.getUrlDecoder();
        return MessageDigest.isEqual(decoder.decode(account.getProperty("passwordHash")),
            passwordHash(password, decoder.decode(account.getProperty("salt"))));
    }

    private static void validatePassword(String password) throws RequestError {
        if (password.length() < 12 || password.length() > 128) {
            throw new RequestError(400, "Пароль должен содержать от 12 до 128 символов.");
        }
    }

    private static String validName(String input) throws RequestError {
        String name = input == null ? "" : input.strip();
        if (name.isEmpty() || name.length() > 60 || name.chars().anyMatch(Character::isISOControl)) {
            throw new RequestError(400, "Введите имя длиной от 1 до 60 символов.");
        }
        return name;
    }

    private static String validEmail(String input) throws RequestError {
        String email = input == null ? "" : input.strip().toLowerCase(Locale.ROOT);
        if (email.length() > 254 || !EMAIL.matcher(email).matches()
                || email.chars().anyMatch(Character::isISOControl)) {
            throw new RequestError(400, "Введите корректный адрес электронной почты.");
        }
        return email;
    }

    private static Map<String, String> form(HttpExchange exchange) throws IOException, RequestError {
        var result = new HashMap<String, String>();
        try {
            for (String pair : body(exchange, 8192).split("&")) {
                String[] parts = pair.split("=", 2);
                if (parts.length == 2) {
                    result.put(URLDecoder.decode(parts[0], StandardCharsets.UTF_8),
                        URLDecoder.decode(parts[1], StandardCharsets.UTF_8));
                }
            }
        } catch (IllegalArgumentException error) {
            throw new RequestError(400, "Неверный формат полей.");
        }
        return result;
    }

    private static String body(HttpExchange exchange, int limit) throws IOException, RequestError {
        byte[] bytes = exchange.getRequestBody().readNBytes(limit + 1);
        if (bytes.length > limit) throw new RequestError(413, "Слишком большой объём данных.");
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static void sendProfile(HttpExchange exchange, Session session, Properties account) throws IOException {
        String summary = "name=" + java.net.URLEncoder.encode(account.getProperty("name"), StandardCharsets.UTF_8)
            + "&email=" + java.net.URLEncoder.encode(account.getProperty("email"), StandardCharsets.UTF_8)
            + "&id=" + session.accountId() + "&offlineUntil=" + session.expiresAt().toEpochMilli();
        send(exchange, 200, "application/x-www-form-urlencoded", summary);
    }

    private static void send(HttpExchange exchange, int status, String mime, String content) throws IOException {
        byte[] payload = content.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", mime + "; charset=utf-8");
        exchange.sendResponseHeaders(status, payload.length);
        exchange.getResponseBody().write(payload);
    }

    private static final class RequestError extends Exception {
        final int status;
        RequestError(int status, String message) { super(message); this.status = status; }
    }
}
