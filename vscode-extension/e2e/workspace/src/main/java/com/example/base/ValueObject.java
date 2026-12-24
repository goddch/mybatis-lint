package com.example.base;

public abstract class ValueObject {
    protected abstract Object value();

    @Override
    public boolean equals(Object other) {
        return other != null && getClass() == other.getClass() && value().equals(((ValueObject) other).value());
    }

    @Override
    public int hashCode() {
        return value().hashCode();
    }
}
