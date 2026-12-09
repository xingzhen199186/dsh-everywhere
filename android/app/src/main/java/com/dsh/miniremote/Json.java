package com.dsh.miniremote;

import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 极小的 JSON 读写工具（2026-12-09）。
 *
 * 从 PairingStore 里那个私有解析器提出来：多台电脑的凭据文件也要解析同一套结构，
 * 两处各留一份只会慢慢长歪。只覆盖配对/凭据文件用到的形状，不做通用 JSON 库。
 */
final class Json {
    private Json() {
    }

    static Object parse(String input) throws IOException {
        return new Parser(input).parse();
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> parseObject(String input) throws IOException {
        Object parsed = parse(input);
        if (!(parsed instanceof Map)) {
            throw new IOException(UiText.t("数据不是 JSON 对象。"));
        }
        return (Map<String, Object>) parsed;
    }

    static String quote(String value) {
        StringBuilder json = new StringBuilder(value == null ? 2 : value.length() + 2);
        json.append('"');
        if (value != null) {
            for (int i = 0; i < value.length(); i++) {
                char c = value.charAt(i);
                switch (c) {
                    case '"':
                        json.append("\\\"");
                        break;
                    case '\\':
                        json.append("\\\\");
                        break;
                    case '\n':
                        json.append("\\n");
                        break;
                    case '\r':
                        json.append("\\r");
                        break;
                    case '\t':
                        json.append("\\t");
                        break;
                    default:
                        if (c < 0x20) {
                            json.append(String.format("\\u%04x", (int) c));
                        } else {
                            json.append(c);
                        }
                }
            }
        }
        return json.append('"').toString();
    }

    static String string(Map<?, ?> object, String name) {
        Object value = object.get(name);
        return value instanceof String ? (String) value : "";
    }

    static long number(Map<?, ?> object, String name) {
        Object value = object.get(name);
        return value instanceof Number ? ((Number) value).longValue() : 0L;
    }

    static boolean bool(Map<?, ?> object, String name) {
        return Boolean.TRUE.equals(object.get(name));
    }

    /** 输入 JSON 里的对象/数组形状在写入时用不到，这里只做解析。 */
    private static final class Parser {
        private final String input;
        private int position;

        Parser(String input) throws IOException {
            if (input == null) {
                throw new IOException(UiText.t("数据为空。"));
            }
            this.input = input;
        }

        Object parse() throws IOException {
            Object value = readValue();
            skipWhitespace();
            if (position != input.length()) {
                throw error();
            }
            return value;
        }

        private Object readValue() throws IOException {
            skipWhitespace();
            if (position >= input.length()) {
                throw error();
            }
            char c = input.charAt(position);
            if (c == '{') {
                return readObject();
            }
            if (c == '[') {
                return readArray();
            }
            if (c == '"') {
                return readString();
            }
            if (c == 't') {
                readLiteral("true");
                return Boolean.TRUE;
            }
            if (c == 'f') {
                readLiteral("false");
                return Boolean.FALSE;
            }
            if (c == 'n') {
                readLiteral("null");
                return null;
            }
            if (c == '-' || (c >= '0' && c <= '9')) {
                return readNumber();
            }
            throw error();
        }

        private Map<String, Object> readObject() throws IOException {
            Map<String, Object> object = new LinkedHashMap<String, Object>();
            position++;
            skipWhitespace();
            if (consume('}')) {
                return object;
            }
            while (true) {
                skipWhitespace();
                if (position >= input.length() || input.charAt(position) != '"') {
                    throw error();
                }
                String name = readString();
                skipWhitespace();
                if (!consume(':')) {
                    throw error();
                }
                object.put(name, readValue());
                skipWhitespace();
                if (consume('}')) {
                    return object;
                }
                if (!consume(',')) {
                    throw error();
                }
            }
        }

        private List<Object> readArray() throws IOException {
            List<Object> array = new ArrayList<Object>();
            position++;
            skipWhitespace();
            if (consume(']')) {
                return array;
            }
            while (true) {
                array.add(readValue());
                skipWhitespace();
                if (consume(']')) {
                    return array;
                }
                if (!consume(',')) {
                    throw error();
                }
            }
        }

        private String readString() throws IOException {
            position++;
            StringBuilder value = new StringBuilder();
            while (position < input.length()) {
                char c = input.charAt(position++);
                if (c == '"') {
                    return value.toString();
                }
                if (c == '\\') {
                    if (position >= input.length()) {
                        throw error();
                    }
                    char escaped = input.charAt(position++);
                    switch (escaped) {
                        case '"':
                        case '\\':
                        case '/':
                            value.append(escaped);
                            break;
                        case 'b':
                            value.append('\b');
                            break;
                        case 'f':
                            value.append('\f');
                            break;
                        case 'n':
                            value.append('\n');
                            break;
                        case 'r':
                            value.append('\r');
                            break;
                        case 't':
                            value.append('\t');
                            break;
                        case 'u':
                            if (position + 4 > input.length()) {
                                throw error();
                            }
                            value.append((char) Integer.parseInt(input.substring(position, position + 4), 16));
                            position += 4;
                            break;
                        default:
                            throw error();
                    }
                } else {
                    value.append(c);
                }
            }
            throw error();
        }

        private Number readNumber() {
            int start = position;
            if (input.charAt(position) == '-') {
                position++;
            }
            while (position < input.length() && Character.isDigit(input.charAt(position))) {
                position++;
            }
            if (position < input.length() && input.charAt(position) == '.') {
                position++;
                while (position < input.length() && Character.isDigit(input.charAt(position))) {
                    position++;
                }
                return Double.parseDouble(input.substring(start, position));
            }
            return Long.parseLong(input.substring(start, position));
        }

        private void readLiteral(String literal) throws IOException {
            if (!input.startsWith(literal, position)) {
                throw error();
            }
            position += literal.length();
        }

        private boolean consume(char expected) {
            if (position < input.length() && input.charAt(position) == expected) {
                position++;
                return true;
            }
            return false;
        }

        private void skipWhitespace() {
            while (position < input.length()) {
                char c = input.charAt(position);
                if (c != ' ' && c != '\t' && c != '\n' && c != '\r') {
                    return;
                }
                position++;
            }
        }

        private IOException error() {
            return new IOException(UiText.t("数据格式不正确，位置 ") + position);
        }
    }
}
