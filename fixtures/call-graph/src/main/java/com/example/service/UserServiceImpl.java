package com.example.service;

import com.example.mapper.UserMapper;
import java.util.Map;

public class UserServiceImpl implements UserService {
    private final UserMapper userMapper;

    public UserServiceImpl(UserMapper userMapper) {
        this.userMapper = userMapper;
    }

    @Override
    public Map<String, Object> getUser(long id) {
        return userMapper.findById(id);
    }

    @Override
    public void rename(long id, String name) {
        userMapper.updateName(id, name);
    }
}
