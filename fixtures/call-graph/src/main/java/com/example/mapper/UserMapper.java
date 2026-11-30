package com.example.mapper;

import java.util.Map;
import org.apache.ibatis.annotations.Param;

public interface UserMapper {
    Map<String, Object> findById(@Param("id") long id);

    int updateName(@Param("id") long id, @Param("name") String name);

    int countAll();
}
